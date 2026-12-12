# AgentSDR data architecture: PostgreSQL engine + Baserow workspace

Status: plan, revised 12 Dec 2026 (fifth version: the second external
review's ten corrections and monitoring folded in). Approved for foundation
work; live sending on it waits for Phase 13. Nothing below is built yet.
Kuma prompts: [kuma-prompts.md](kuma-prompts.md).

## 1. The model

**PostgreSQL is the execution engine. Baserow is the customer's business
database and the friendly view of everything.**

> Golden rule: every operation needed to execute a campaign is available in
> PostgreSQL. A worker never needs a live Baserow call to send an email that
> is already prepared.

```mermaid
flowchart TD
    A[AgentSDR dashboard] --> B[Next.js API]
    B --> C[(PostgreSQL primary)]
    C --> C2[(Standby + WAL archive + backups)]
    C --> D[Job queues]
    C --> E[Baserow sync outbox]
    D --> G[Workers]
    G --> H[Emailit / Gmail]
    G --> I[OpenRouter, research, discovery]
    G --> Z[Zernio]
    E --> K[Sync worker]
    K --> L[Rate limiter + circuit breaker]
    L --> M[(Customer Baserow: one client, many connections)]
    M --> N[Baserow webhook] --> O[Sync inbox] --> C
    P[Reconciler every 15 min / nightly] --> M
    P --> C
```

| Lives in | What |
|---|---|
| PostgreSQL only | sign-in, organizations, members; send claims, queues, locks, leases; idempotency keys; rate-limit state; sync outbox / inbox / row map / conflicts; schema registry; raw email events; campaign revisions; encrypted secrets; audit |
| PostgreSQL **and** Baserow | leads, companies, lead lists, CRM stages, campaigns, steps, enrollments, emails sent, replies, meetings, suppressions, daily analytics |
| Baserow only | customer's own extra fields, views, comments and notes they add by hand (read back when the blueprint knows the field) |

Secrets: **encrypted in PostgreSQL**, as today (`grid_provider_credentials`,
AES-256-GCM with `INTEGRATION_CREDENTIALS_KEY`). Baserow shows only a masked
hint (`sk_…4f2a`), status and last check.

## 2. What already exists (reuse, do not duplicate)

Audit of the current schema (12 Dec 2026, 144 tables):

| Proposed | Already in AgentSDR | Gap to close |
|---|---|---|
| organizations | `organizations`, `members`, `teams` (Better Auth) | none |
| Baserow connections, credential ref | `grid_providers` + `grid_provider_credentials` (encrypted, per organization); two Baserow rows today (`social-baserow`, `v2-provider-baserow`) | one shared client; connection records per purpose (§3.1); health |
| credential registry | same; masked hint + last check in `config` | rotation history (`credential_versions`) |
| workspace / table / field registry, schema migrations | none (Social keeps a field mapping in `social_settings.mapping`) | **new** |
| leads, companies | `people` (unique org + lower(email), org + linkedin_url), `companies` (unique org + domain), `entity_columns` custom fields | `version` |
| lead lists | none | **new** `lead_lists` + `lead_list_memberships` |
| lead identities | the `people` unique indexes; `discovery_identity_keys` (Lead Discovery only); `identityKeys()` in imports | **new** `lead_identities` + `lead_duplicate_reviews` |
| suppression | `outreach_suppression_list` (unique org + email); `crm_person_contact_policies` (Do Not Contact per person); re-checked right before every send (`scheduler.ts`) | one suppression service for every entry point (§5.1) |
| campaign versions | `outreach_campaigns.intelligence` keeps a `revision`, approval, and the last 20 revisions in JSON; approval refused while active; `outreach_email_drafts` record `strategy_revision`, agent / task prompt versions, profile version and model; a new revision retires unsent drafts | **new** append-only `outreach_campaign_revisions` (no 20 cap); `outreach_emails.strategy_revision` + `draft_id` so every send names what it was built from |
| enrollments | `outreach_leads` (unique person + campaign) | `version`, `campaign_revision` |
| email sends | `outreach_emails`: unique (lead, step_number) is the send claim; subject/body persisted before the call; DNC and suppression re-checked after the claim | `uncertain` → reconcile → `manual_review` |
| provider idempotency | Emailit `Idempotency-Key` = `outreach_emails.id`; `crm_send_attempts` (one terminal state); Gmail reconciled from Sent (`sendReconcile.ts`) | replay rule inside Emailit's 24 h window |
| send attempts | `crm_send_attempts` (CRM); campaign sends keep only an `attempts` count | **new** `outreach_send_attempts` |
| job queues | `crm_jobs`, `grid_jobs`, `outreach_generation_jobs` (heartbeat leases), Emailit worker, `station_message_jobs` (all `FOR UPDATE SKIP LOCKED`); `scheduled_job_runs` | `lease_version` fencing; a `baserow_sync` queue; no unified rewrite |
| sync outbox | `social_outbox` (one pending row per target, lease, backoff) | **generalize** to `baserow_sync_outbox` (§3.2), move Social onto it |
| sync inbox | `crm_webhook_events` (unique org + provider_event_key, retries) | reuse with `source = 'baserow'` |
| row mapping | `social_dispatches.baserow_row_id`; research `tableRef` + row id | **new** `baserow_row_map` keyed by registry table |
| rate limiter, circuit breaker | per-call timeouts only | **new** |
| imports | `import_runs` (mapping, stats), inside the request (5 MB, row cap) | background chunks, progress, list membership |
| email events | `outreach_emails.emailit_opened_at / clicked_at`, raw Emailit webhooks | **new** `email_events`, `email_engagement` |
| daily metrics | computed by queries on each page load | **new** `campaign_daily_metrics`, rebuildable |
| API usage | `api_usage_events` | daily roll-up to Baserow |
| audit | `crm_events` (CRM only) | **new** `audit_events` |
| backups / recovery | none documented | **new** §8 |
| row-level security | `inOrg()` in every query; `scripts/e2e/tenancy-isolation.ts` | optional later |

## 3. PostgreSQL: new tables and columns

All new tables are scoped (`organization_id uuid NOT NULL REFERENCES
organizations(id)`), classified in `src/lib/tenancy/registry.ts`, listed in
`OWNED_TABLES`, created by a `scripts/*.ts` migration with `IF NOT EXISTS`,
and described in a Drizzle `schema.ts`. Before each, check the live schema
for an equivalent (§2 is the starting point, not a guarantee).

### 3.1 Connections and registry (`src/lib/baserow/schema.ts`)

**Many connections, one client.** An organization may have several Baserow
connections (Cloud and self-hosted, different accounts, a provisioning
login). Each is a `grid_providers` row; one is the organization default.
Each workspace names its connection, so Social Media keeps its own login
while CRM and Campaigns can share another. One client
(`src/lib/baserow/client.ts`) serves them all; health, circuit and rate slots
are per connection.

- `baserow_workspaces`: connection id, purpose (`access`, `leads_crm`, `campaigns`, `social`, custom), Baserow workspace id, database id, blueprint key + version, status, last structure check. Unique (org, connection, Baserow workspace id).
- `baserow_tables`: id (the **table registry id**), workspace, logical key (`leads`, `emails`, …), Baserow table id, sync direction (`push`, `pull`, `both`), sync status, last sync. Unique (workspace, logical key) and (workspace, Baserow table id).
- `baserow_fields`: table registry id, logical key, Baserow field id, expected type / options, actual type, required, owner (`agentsdr` / `baserow` / `both`), validation status. Unique (table registry id, logical key).
- `baserow_schema_migrations`: from / to version, detected differences, plan, status, applied at, verified at.
- Connection health (consecutive failures, last success, last error) in the connection's config.

### 3.2 Sync

Every sync row names the **table registry id**, never a bare logical key, so
two workspaces holding a `leads` table never collide.

- `baserow_row_map`: (org, table registry id, entity id) → Baserow row id; `local_version`, `last_synced_version`, `last_synced_hash`, `last_synced_values` (jsonb: the values last written or read, the base of the three-way compare), `remote_modified_at`, `last_synced_at`, `tombstoned_at`. Unique (org, table registry id, entity id) and (org, table registry id, Baserow row id).
- `baserow_sync_outbox`: one row per (org, table registry id, entity id), not per change. `desired_version`, `claimed_version`, `completed_version`, `lease_version`, `lease_until`, `request_started_at`, operation (upsert / delete), status (`pending`, `processing`, `uncertain`, `reconciling`, `synced`, `retry_wait`, `conflict`, `manual_review`, `blocked`, `dead_letter`), attempts, next attempt, error code. Index (next_attempt_at, id) where status in (`pending`, `retry_wait`, `uncertain`).
- `baserow_sync_conflicts`: entity, field, base value, AgentSDR value, Baserow value, rule applied or `needs_person`, resolved by / at.
- `baserow_reconcile_cursors`: table registry id → last `updated_on` cursor, last full compare, rows checked, drift found.
- `baserow_quota_groups`: base URL, quota scope (`account` / `workspace` / `instance`), maximum concurrency, cooldown until. Each connection has a `quota_group_id`; connections known to use the same Cloud account share one group (four connections on one account share 8 slots, not 32). Until Baserow's grouping is confirmed, Cloud connections under the same account default to one group.
- `baserow_sync_state`: per quota group: circuit (closed / open / half-open), open until, last success.
- `baserow_rate_slots`: shared semaphore per quota group (slot, holder, lease until).

**Outbox algorithm (no stale overwrite).**
1. A change bumps the entity `version` and upserts its outbox row with `desired_version = greatest(desired_version, version)` in the same transaction.
2. A worker claims with SKIP LOCKED: `claimed_version = desired_version`, `lease_version = lease_version + 1`, `lease_until`. One row per entity means one worker per entity at a time.
3. It builds the payload from **current** state and writes only the AgentSDR-owned fields that differ from `last_synced_values`, after comparing the Baserow row's current values with `last_synced_values`; a field changed on both sides is resolved by §5.
4. Acknowledge with `UPDATE … SET completed_version = claimed_version … WHERE lease_version = <mine>`; zero rows means the lease was lost and the result is discarded. If `desired_version > claimed_version`, the row returns to `pending`.
5. **In-flight requests.** The HTTP timeout (Sending rule, default 20 s) is always shorter than the lease (default 60 s), and the worker renews its lease while a request is open. A request that times out, or a lease that expires with `request_started_at` set, moves the row to `uncertain`, never straight back to `pending`.
6. **Reconciling.** An `uncertain` row is taken by the reconciler (`reconciling`): it re-reads the Baserow row (or searches by `AgentSDR ID` for a create) and compares its `AgentSDR Version` with the row map. Equal to the claimed version → `synced`. Older → `pending` (a repair write from current state). Newer than PostgreSQL knows, or values matching neither side → `conflict`, then `manual_review` if the rules in §5 cannot settle it. No other write for that entity runs until this finishes.
7. **Late writes.** Baserow has no conditional write, so a request delayed past its lease can still land after a newer one. The design therefore promises **eventual convergence with stale-write detection and repair**, not prevention: every write carries `AgentSDR Version`; the inbound path and the 15-minute reconciler treat a Baserow row whose version is lower than `completed_version` as stale and enqueue a repair write.
8. After the retry budget → `dead_letter`. Schema, permission, credential or row-limit errors → `blocked`, resumed when the cause is fixed. Settings → Baserow → **Sync health** shows pending, blocked, conflicts and dead letters, with Retry / Resolve.

### 3.3 Leads

- `lead_identities`: person id, type (`email`, `linkedin`, `name_company`), normalized value. Unique (org, type, value) for `email` and `linkedin`; inserted in the same transaction as the person, so two concurrent imports cannot both create the same lead.
- `lead_duplicate_reviews`: candidate, matched person ids, reason, status.
- `lead_lists`: name, source, created by. Unique (org, name).
- `lead_list_memberships`: (list, person) unique, added by (import run or person), added at. A person can be in many lists without being duplicated.
- `people`, `companies`, `outreach_campaigns`, `outreach_leads`, `lead_lists`: `version bigint NOT NULL DEFAULT 1`, bumped on every change.
- Deleting a lead (in AgentSDR or Baserow): tombstone first, cancel pending sends and enrollments, then remove; the row map keeps the tombstone so a late webhook cannot recreate it.

### 3.4 Campaign revisions

- `outreach_campaign_revisions` (append-only): campaign, revision number, campaign snapshot (settings, mailboxes, sending rules), strategy (brief, steps, instructions), audience snapshot (list / filter and count at launch), prompt versions, approved by / at. Unique (campaign, revision). Replaces the 20-entry JSON history, which is backfilled.
- `outreach_leads.campaign_revision`: the revision the lead was enrolled under; its remaining steps keep using it.
- `outreach_emails.strategy_revision` and `draft_id`: what that send was built from.
- A change while Active is saved as a new revision. On approval, each enrollment moves or stays by its state:

| Enrollment state | On a newly approved revision |
|---|---|
| No email sent, no draft | moves to the new revision |
| Draft generated / waiting approval | moves; the old draft is retired and its approval invalidated; a new draft is generated |
| Email scheduled (claimed, not yet sending) | moves only if the claim can be cancelled; then regenerated and re-checked |
| Sending | keeps its revision |
| Uncertain | keeps its revision, frozen |
| Mid-sequence (at least one email sent) | keeps its revision by default; "apply to everyone not yet sent this step" moves them, shown with the count first |
| Replied, stopped, completed | stays stopped |
| Suppressed / unsubscribed | stays suppressed |

  A revision never overrides suppression, consent or an uncertain send.

### 3.5 Execution

- `outreach_send_attempts`: email id, attempt number (unique per email), worker, lease version, provider, provider account id (the mailbox / Emailit key used), idempotency key, payload hash, recipient, first attempt at, `safe_retry_until` (first attempt + 24 h, minus a margin), started / finished, provider status, error, outcome (`accepted`, `rejected`, `uncertain`). Written **before** the provider call.
- `outreach_emails.status` gains `uncertain` and `manual_review`. The recipient, subject, body and payload hash of an uncertain send are frozen: a later email change on the lead does not alter what is reconciled or replayed.
- `lease_version bigint` on the lease-based job tables; completion checks it.
- Tenant fairness: workers take at most N items per organization per tick (a Sending rule), so one large customer cannot fill every slot.

### 3.6 Imports

- `import_runs` gains status, target table registry id, target list id, total / processed / inserted / duplicate / invalid / review counts, file reference, file hash (the same file uploaded twice is flagged).
- `import_chunks`: (run, chunk number) unique, start / end row, status, attempts, checkpoint. Each chunk commits people, identities and memberships together, so a replayed chunk finds its own rows and adds nothing.

### 3.7 Analytics

- `email_events`: email id, campaign id, channel, provider event id (unique per provider), type (delivered, opened, clicked, bounced, complained, unsubscribed, replied), occurred at, received at, metadata. Index (org, campaign, occurred_at).
- `email_engagement`: one row per email: first delivered / opened / clicked / replied at, open count, click count. Unique metrics come from a "first … at" becoming set, never from counting events.
- `email_engagement` "first … at" values are set with `LEAST(existing, incoming)` (a null existing value takes the incoming one), so a late but earlier event wins. If that moves the event to an earlier day, both days' rows are corrected (decrement the old day, increment the new) in the same transaction.
- `campaign_daily_metrics`: unique (org, campaign, channel, date in the organization's time zone): sent, delivered, unique opens, unique clicks, replies, positive replies, bounces, unsubscribes, meetings. Incremented as sources change; a nightly job can rebuild any range from the sources below and corrects drift.

| Metric | Authoritative source |
|---|---|
| Sent | `outreach_emails` with status `sent` (provider accepted), by sent at |
| Delivered, bounces | `email_events` (delivered / bounced) |
| Unique opens, unique clicks | `email_engagement` first opened / clicked at |
| Replies | reply records (CRM conversations / inbound messages), once per email |
| Positive replies | the reply's current classification (interested, meeting request, referral); a reclassification moves the count |
| Meetings booked | `crm_meetings` / AI-campaign bookings by booked at; a cancellation before the meeting removes it, a reschedule does not |
| Unsubscribes | suppression events with reason unsubscribed |

- Machine opens are flagged, not dropped.

### 3.8 Security and audit

- `credential_versions`: provider row, version, masked value, rotated at / by, revoked at.
- `audit_events`: actor, action, target, details, at. Index (org, created_at). Every suppression change, cancellation, credential change, conflict resolution and deletion writes one.
- Logs redact credentials, tokens and email bodies (`src/lib/social/redact.ts` is the pattern).

### 3.9 Offboarding

- `tenant_deletion_jobs`: org, requested by, status, step.
- `tenant_deletion_resources`: job, resource, status, verified at.
- The deletion job and its resource rows are **not** removed with the organization: they reference it by id without a foreign key, so the job survives the delete, can resume after a crash, and keeps the evidence.
- Order:
  1. Disable the organization's execution (sending, AI calls, sync).
  2. Cancel pending jobs.
  3. Fence active workers (bump lease versions; wait for in-flight work to end or turn uncertain).
  4. Stop normal synchronization.
  5. Inventory resources (Baserow workspaces, R2 objects, provider webhooks, Langfuse, files).
  6. Delete authorized external resources using retained, restricted access (Baserow workspaces only if the customer authorized deletion, else disconnect).
  7. Verify each external deletion or disconnection.
  8. Revoke the remaining credentials.
  9. Delete PostgreSQL tenant rows, children first.
  10. Remove files and caches.
  11. Record the permitted deletion evidence (what, when, by whom; no personal data).
  12. Backups age out under the retention policy; a restore drill excludes the deleted organization.

## 4. Baserow: workspaces and tables

| Workspace | Tables | Direction |
|---|---|---|
| **AgentSDR Access** (admins) | Connections, Team Access (one row per person and workspace), Workspace Registry, Sync Health, Audit Log | PostgreSQL → Baserow only |
| **AgentSDR Leads & CRM** | Leads, Companies, Lead Lists, Import History, CRM Pipeline, Notes & Tasks, Suppressions | both ways, field ownership §5 |
| **AgentSDR Campaigns & Analytics** | Campaigns, Sequence Steps, Enrollments, Emails, Replies, Meetings, Comments, Daily Analytics, API Usage | PostgreSQL → Baserow, plus Campaigns / Steps (while Draft) / Comments back |
| **Social Media** | the n8n content table (unchanged) + Dispatches | as today (`src/lib/social/mapping.ts`): n8n writes content, AgentSDR approves, Zernio publishes, PostgreSQL keeps analytics; moved onto the shared outbox |

**System fields on every synced table:** `AgentSDR ID` (immutable),
`AgentSDR Version`, `Created At`, `Updated At`. Only Audit Log is
append-only (`AgentSDR ID` + `Created At`). Hashes, cursors and retry state
stay in PostgreSQL. Social Media keeps its own identities (`Asset ID`,
`Dispatch ID`).

| Table | `AgentSDR ID` |
|---|---|
| most tables | the PostgreSQL row id |
| Audit Log | the audit event id |
| Daily Analytics | `daily:<campaign id>:<channel>:<YYYY-MM-DD>` (organization implied by the workspace, checked against the registry) |
| API Usage | `usage:<provider>:<action>:<YYYY-MM-DD>` |

Deterministic IDs let a retried create find the existing row.

**Rows arriving from Baserow** (webhook or reconcile):

```mermaid
flowchart TD
    A[Baserow row received] --> B{Row map has this Baserow row id?}
    B -->|Yes| C{AgentSDR ID matches the map?}
    C -->|Yes| D[Process update by field ownership]
    C -->|No| E[Do not apply; restore ID; Sync health]
    B -->|No| F{AgentSDR ID filled in?}
    F -->|Yes| G[Treat as copied or edited row: do not trust it; Sync health]
    F -->|No| H{Customer may create in this table?}
    H -->|No| I[Flag unauthorized row; leave it untouched]
    H -->|Yes| J[Validate and deduplicate via lead_identities]
    J --> K[Create or match the PostgreSQL record]
    K --> L[Create row map; write AgentSDR ID and Version back]
```

A customer-supplied `AgentSDR ID` is never trusted on its own: it is used
only when the row map already ties it to that Baserow row in that
organization's registered table. A new row that matches an existing lead
(same email or LinkedIn) is linked to it; if the existing lead already has a
Baserow row, the new row is flagged as a duplicate in Sync health.

| Table | Customer can create rows in Baserow |
|---|---|
| Companies, Leads, Lead Lists, Notes & Tasks, Comments | yes |
| CRM Pipeline | yes, validated by the CRM state machine |
| Suppressions | yes (applied by its Scope, §5.1) |
| Campaigns, Sequence Steps | yes, as Draft only |
| Import History, Enrollments, Emails, Replies, Meetings, Daily Analytics, API Usage | no |
| everything in Access | no |

Cross-workspace references are `Lead ID` text plus readable copies (Baserow
links work only inside one database). Per-event analytics never go to
Baserow. Row budget per campaign of N leads and S steps ≈ N + N×S + replies
+ days, watched per workspace.

## 5. Who owns which field

| Field | Authority | Notes |
|---|---|---|
| Lead name, title, company details, custom fields | Baserow | edits flow in; AgentSDR edits flow out |
| Lead email | Baserow, after validation | applies from the next unsent step; an uncertain send keeps its frozen address |
| Do Not Contact, unsubscribe, suppression | **PostgreSQL suppression service** | §5.1 |
| Campaign settings, steps, instructions | Baserow while Draft; then revisions | §3.4 |
| Current step, next send, send status, provider ids, retries | PostgreSQL | read-only in Baserow |
| Analytics | PostgreSQL | Baserow gets daily rows |
| CRM stage | both | moves run through the CRM state machine |

**Conflicts (three-way).** Per field, compare base (`last_synced_values`),
AgentSDR's value and Baserow's value. One side changed → take it. Both
changed to the same value → nothing. Both changed differently → the field's
owner wins; for `both` fields the later change wins and the other is kept in
`baserow_sync_conflicts`; a CRM stage the state machine refuses waits for a
person. An inbound change equal to the last synced values is ignored (loop
prevention); an inbound event older than `remote_modified_at` is ignored
(stale event).

### 5.1 One suppression service

Every entry point calls one function (`suppress(target, scope, reason,
source, actor)`). Scope is decided by the event, never widened by syncing:

| Event / entry point | Scope | Person Do Not Contact | Address blocked |
|---|---|:---:|:---:|
| Hard bounce | address | no | yes |
| Temporary delivery failure | retry policy | no | no |
| Unsubscribe link or reply | person | yes | yes (that address) |
| Spam complaint | person | yes | yes (that address) |
| Leads → Do Not Contact ticked, Lead Status = Do not contact, CRM Stage = Do not contact | person | yes | yes (current address) |
| Suppressions row, Scope = Person | person | yes | yes |
| Suppressions row, Scope = Address | address | no | yes |
| AgentSDR UI, API, MCP | as chosen | | |

It writes `crm_person_contact_policies` (person) or `outreach_suppression_list`
(address), stops affected enrollments, cancels unsent drafts and scheduled
sends, writes `audit_events`, and enqueues Baserow updates:

- **Person scope** sets all person places alike: Do Not Contact ticked, Lead Status and CRM Stage = Do not contact, a Suppressions row with Scope = Person.
- **Address scope** adds a Suppressions row with Scope = Address and never touches Do Not Contact, Lead Status or CRM Stage. If the lead later gets a new address, outreach can resume on it.
- Leads gets a read-only **Outreach Eligibility** (Eligible, Person suppressed, Address suppressed, Invalid email, Verification required, Temporarily paused), computed in PostgreSQL, so the reason is visible without overloading Do Not Contact.
- Unticking or deleting in Baserow never restores outreach. Clearing needs an admin in AgentSDR (audited); then the Baserow fields are rewritten.

**Freshness**, tracked separately for Leads, CRM Pipeline and Suppressions
(Sending rules):

| Setting | Default |
|---|---|
| Webhook processing | immediate |
| Incremental reconcile of these three tables | every 5 min |
| Incremental reconcile of other tables | every 15 min |
| Freshness warning | 10 min since last successful reconcile |
| Freshness pause (sending stops for the organization, with the reason) | 15 min |
| Full reconcile | nightly |

Sending resumes only when all three are fresh again. The 15-minute pause is a
business-risk setting: a Do Not Contact ticked only in Baserow can reach
AgentSDR that late. Organizations that never edit suppression in Baserow can
raise it.

## 6. Key flows

**Send an email** (exists; hardened):
1. Claim: insert `outreach_emails` (unique lead + step) with the exact recipient, subject, body, revision and draft id.
2. Re-check enrollment, suppression (§5.1), consent, campaign active, freshness.
3. Insert `outreach_send_attempts`; call Emailit with `Idempotency-Key = email id`.
4. Accepted → provider ids, advance the enrollment, enqueue the Baserow sync, in one transaction.
5. Timeout → `uncertain`, then:

```mermaid
flowchart TD
    A[Send timeout] --> B[Mark uncertain]
    B --> C{Provider event for this email? webhook delivered / bounced with our id}
    C -->|Yes| D[Accepted]
    C -->|No| E{Before safe_retry_until?}
    E -->|Yes| F{Still permitted? suppression, enrollment, campaign}
    F -->|Yes| G[Replay frozen payload, same key, same provider account]
    F -->|No| H[Reconcile without resending]
    E -->|No| H
    H --> I[Search provider history: recipient + time window]
    I --> J{Exact match? recipient, subject, sent time, our meta id on the returned email}
    J -->|Yes| D
    J -->|No| K[manual_review]
    G -->|Accepted or replayed response| D
```

   Emailit's email list filters by recipient, sender, subject, status,
   created date, API key and sending domain, not by our metadata (per the
   review's reading of Emailit's API reference; re-check when building), and
   needs a full-access key. So the search narrows by recipient and time
   window, and a candidate counts only if its returned metadata or headers
   carry our send id; anything less is `manual_review`. A replay always uses
   the original provider account, key and payload; a different mailbox is
   never a retry. If the organization's Emailit key is not full-access,
   reconciliation relies on webhooks and the replay window only.

**Sync out / in, imports:** §3.2, §3.6.

**Baserow down:** circuit opens after 5 transient failures; pages read
PostgreSQL with "Baserow last synced 10:42"; sending continues subject to
freshness; the outbox drains on recovery. Down for days: the outbox holds one
row per entity, so it is bounded by changed entities, not changes; alerts at
10,000 pending rows or 24 h oldest; full reconcile on recovery.

## 7. Rate limiting and errors

8 shared slots per **quota group** (§3.2; Cloud allows 10 concurrent),
batches up to 200 rows, backoff 2 s doubling to 5 min with jitter,
`Retry-After` respected, circuit after 5 failures, half-open after 30 s,
HTTP timeout 20 s under a 60 s lease. All are Sending rules
(`src/lib/channels/rules.ts`). Confirm Cloud's grouping (account or
workspace) in Phase 0; until then connections on one Cloud account share a
group.

| Error | Outbox status | Action |
|---|---|---|
| 400 invalid value | rest of batch retried | batch split; that row `dead_letter` with the reason |
| 401 | `blocked` | connection paused: "Baserow sign-in failed" |
| 403 | `blocked` | table paused: permission message |
| 404 table / field | `blocked` | structure check runs |
| 429, 5xx | `retry_wait` | backoff; circuit |
| timeout, lost lease mid-request | `uncertain` | reconciled before any other write (§3.2) |
| row limit | `blocked` (creates only) | updates continue; warning |
| type mismatch | `blocked` (that field) | structure check |

## 8. PostgreSQL recovery

PostgreSQL holds everything that executes, so it gets production-grade
recovery before sending moves onto this design.

| Requirement | Target |
|---|---|
| Point-in-time recovery (WAL archive) | RPO ≤ 5 min |
| Standby / managed failover | RTO ≤ 60 min |
| Full encrypted backups | daily, kept 30 days (subject to the retention policy) |
| Restore test | monthly, to a disposable database, with the e2e scripts run against it |
| `INTEGRATION_CREDENTIALS_KEY`, `BETTER_AUTH_SECRET` | stored apart from the database and its backups; without them no credential can be decrypted |
| PostgreSQL unreachable | workers stop claiming; nothing sends from memory |

**After restoring an older backup**, sending stays paused until a recovery
run: reconcile Emailit and Gmail sent mail since the restore point into
`outreach_emails` (nothing is sent twice), re-apply unsubscribes, bounces and
complaints from the providers, re-read Baserow Suppressions and Do Not
Contact, then resume (`scripts/recover-after-restore.ts`, Phase 12).

## 9. Monitoring

Sync health covers Baserow; these cover the whole engine. Initial
thresholds, tuned after load testing; each alert goes to the platform
operator and, where it is one organization's problem, to its admins.

| Metric | Alert |
|---|---|
| Oldest due email not sent | more than 5 min past due |
| Uncertain emails | any unresolved for 30 min; any in `manual_review` |
| Duplicate send detected (two provider ids for one email, or one recipient + step twice) | immediate, critical |
| Dead-letter rows (sync or jobs) | any new |
| Worker heartbeat missing | more than 2 min |
| Suppression freshness | over 10 min (warning), 15 min (sending paused) |
| Baserow sync backlog | over 10,000 rows or oldest over 24 h |
| Database storage / connection use | above 80% (`DB_POOL_MAX`, `pg_stat_activity`) |
| Backup or WAL archive failure | immediate |
| Provider credential failure | immediate |
| Tenant isolation test failure | blocks deployment |

Stored as `monitoring_checks` results by a platform job (every minute,
production only); no new infrastructure (no Redis, Kafka or extra services
until measured load needs them).

## 10. Schema management

Blueprints in code (`src/lib/baserow/blueprints/*.ts`, versioned) generate
the Kuma prompt and drive the structure check and repair. Tables are created
in dependency order (linked tables first).

| Difference | Action |
|---|---|
| field or table renamed | keep using the id |
| optional field missing | offer to create |
| required field missing | pause that table; Fix automatically creates it and refills AgentSDR-owned values from PostgreSQL; customer-owned values are reported as lost |
| select option missing | add it |
| wrong type | pause; guided conversion |
| table deleted | recreate, remap, resync from PostgreSQL |
| extra customer field | keep; never touched |
| new blueprint version | additive migration, verified by a structure check, recorded in `baserow_schema_migrations` |

Structural changes need the email + password sign-in (or a provisioning
login kept apart from the sync connection); day-to-day sync can run on
database tokens.

## 11. Execution phases

| # | Phase | Main work | Priority |
|---|---|---|---|
| 0 | Audit and documents | §2; this revision; confirm Emailit list filters and full-access key, and Baserow's concurrency grouping | critical |
| 1 | Connections | **done** (code: `src/lib/baserow/`, `/api/baserow/*`; tables by `scripts/create-baserow-connection-tables.ts`; proof `scripts/e2e/baserow-connections.ts`). Shared client; many connections with one default; quota groups; Social and Imported Leads rows registered in place; health; `baserow_credential_versions`; masked view for the Access mirror | critical |
| 2 | Blueprints & registry | **done** (blueprints: `src/lib/baserow/blueprints/`; check and fix: `structure.ts` / `structure.server.ts`, `/api/baserow/structure/*`; tables by `scripts/create-baserow-registry-tables.ts`; proof `scripts/e2e/baserow-structure.ts`; page Settings → Data sources → Baserow). 4 blueprints with system fields and create permissions; `baserow_tables` / `baserow_fields` / `baserow_schema_migrations`; read-only structure check (Social via its own mapping check); Fix automatically (adds only; type changes only where lossless or the table is empty; one run per workspace); Kuma prompts generated from the blueprints | critical |
| 3 | Isolation & credentials | **done** (registry: the 7 `baserow_*` tables plus their per-organization uniques in `PER_ORG_UNIQUES`, `check-organization-scope.ts --contract` passes; `scripts/e2e/tenancy-isolation.ts` probes every `/api/baserow` route with A's connection and quota group ids and has a Baserow section: no A connection id, sign-in email or Baserow id reaches B, B cannot assign A's connection or reuse A's Social sign-in, A's rows unchanged; a quota group of another organization is refused before any credential is sent; `redact()` also masks Baserow JWTs, `JWT …` headers, `*token` / `jwt` / `password` keys and query parameters). New tables in the registry + contract check; isolation e2e covers Baserow routes; log redaction | critical |
| 4 | Identities & suppression | **done** (`scripts/create-identity-suppression-tables.ts`: `lead_identities` kept by triggers on people/companies and backfilled, `lead_duplicate_reviews` opened for a shared email/LinkedIn or the same name at the same company, never merged automatically, resolved at `/api/leads/duplicate-reviews`; `audit_events`; `outreach_suppression_list.scope` / `person_id` / `source`. `src/lib/suppression/service.ts` is the one entry point: unsubscribe and complaint are the whole person (Do Not Contact everywhere plus the address, through `setPersonDoNotContactInTransaction`), a hard bounce or provider block the address only; clearing Do Not Contact lifts only its own person-scope blocks; an address block is lifted by owners and admins, audited. Unsubscribe link, Emailit worker and inbound, Gmail bounces and initial-outreach use it. Outreach Eligibility at `/api/leads/eligibility`. Freshness: general Sending rules (warn 10 min, pause 15 min) over the Leads & CRM tables' `last_reconciled_at`; not applicable until the Phase 7 sync sets it, so the email scheduler's pause is a no-op today. `scripts/e2e/suppression-scopes.ts`). `lead_identities` backfill; duplicate reviews; the scoped suppression service and Outreach Eligibility; per-table freshness | critical |
| 5 | Campaign revisions | **done** (`scripts/create-campaign-revisions.ts`: append-only `outreach_campaign_revisions`, one row per approved revision with brief, steps, campaign snapshot, audience count and prompt versions, backfilled from the JSON history; `outreach_leads.campaign_revision` stamped on enrollment by trigger; `outreach_emails.strategy_revision` + `draft_id`. Rules in `src/lib/outreach/revisions.ts`: on approval a lead with nothing sent moves, a lead mid-sequence or with an unsettled claim keeps its revision, stopped and suppressed stay; drafts, bulk review, the launch review, the queue and the final send gate all use the lead's own revision. Editing still requires pausing (owner's decision, 12 Dec 2026); "apply to everyone not yet sent this step" and cancelling a claim wait for Phase 6. `scripts/e2e/campaign-revisions.ts`). `outreach_campaign_revisions` backfilled; revision on enrollments and emails; the switching rules in §3.4 | critical |
| 6 | Queue fencing & send safety | **done** (`scripts/create-send-attempts.ts`: `outreach_emails.lease_version`, `recipient`, `payload_hash`, statuses `uncertain` / `manual_review` (CHECK); `outreach_send_attempts`, one row per provider call written before it — worker, lease, provider account (mailbox + key fingerprint), idempotency key = the email id, payload hash, safe retry window 23 h from the first attempt, outcome. Rules in `src/lib/outreach/sendAttempts.ts` (§6 flowchart, tested); a retake bumps the lease and every completion is fenced on it. A timeout is `uncertain`: the claim holds, the tick never resends it. Emailit reconcile: a provider record settles it; inside the window, still permitted, same mailbox and key, intact payload → replayed once with the frozen payload and the same key; otherwise `manual_review`. Gmail (no idempotency key) settles from Sent or goes to `manual_review`. A person decides from the lead panel ("It was sent" / "It was not sent — try again"; `/api/outreach/sends`, fenced, audited `outreach.send_reviewed`); campaign stats count them. Fairness: the email tick serves organizations in random order, each capped at the `sendsPerTick` Sending rule (default 25). Webhook events and discovery batches were already fenced (attempts / `lease_token`). `scripts/e2e/send-safety.ts`) | critical |
| 7 | Outbox, inbox, conflicts | **done**, except Social (`scripts/create-baserow-sync-tables.ts`: `version` on people, companies, suppressions, campaigns, enrollments and emails, bumped by trigger; `baserow_row_map`, `baserow_sync_outbox` (one row per entity, desired / claimed / completed / lease versions), `baserow_sync_conflicts`; AFTER triggers on those six tables queue every write path, and only for a workspace an owner or admin switched on (`baserow_workspaces.sync_enabled`, off by default; a Do Not Contact change bumps the person). Engine `src/lib/baserow/sync/engine.server.ts`: SKIP LOCKED claims, lease renewed before each request, fenced acknowledgements, a lost answer to a write is `uncertain` and reconciled by reading the row's `AgentSDR Version` (equal → synced, older or missing → written again, newer → conflict); stale-write repair; Baserow's changes taken first by field owner (§5), then only differing fields written, so no echo. Inbound: a per-table Baserow webhook (password connections, public https only; secret encrypted, header checked timing-safe) → `crm_webhook_events` (source `baserow`) → the §4 flowchart: customer-added Leads, Companies and Suppressions become records; copied, duplicate, invalid and unauthorized rows are conflicts; a Do Not Contact tick suppresses. Remote delete: Leads / Companies wait for a person, Suppressions are put back; a local delete removes the row or marks it Cleared. Tables: Leads, Companies, Suppressions both ways; Campaigns, Enrollments, Emails from PostgreSQL (edits put back). Sync health on Settings → Baserow (switch, queue per table, conflicts, stuck rows, Try again / Put back / Use AgentSDR's / Dismiss; `/api/baserow/sync/*`). Production-only loop + background pass, `PAUSE_BASEROW_SYNC`. `scripts/e2e/baserow-sync.ts`, 26 checks against a fake Baserow. **Deferred:** Social stays on `social_outbox` (working publishing left untouched); CRM Pipeline, Notes & Tasks, Lead Lists, Import History, Sequence Steps, Replies, Meetings, Comments, Daily Analytics and Access arrive with the phases that own their data; `last_reconciled_at` (freshness) belongs to the Phase 8 reconciler) | critical |
| 8 | Limits, reconciliation, monitoring | **done**, with the gaps below (`scripts/create-baserow-limits-monitoring.ts`: `baserow_rate_slots`, `baserow_reconcile_cursors`, global `worker_heartbeats` and `monitoring_checks`). Limits (`src/lib/baserow/sync/limiter.server.ts`, `limits.ts`): every sync request holds one of the quota group's `max_concurrency` slots (leased rows, so it holds across instances) and passes the circuit: `baserowCircuitFailures` failures in a row (no answer, 429, 5xx) open it for `baserowCircuitCooldownSeconds`, then one request probes; a 429's Retry-After pauses the whole group. A paused group's rows are not claimed, and a request our own limits refuse costs no attempt. Backoff, attempts, timeout and lease are general Sending rules (`baserow*`), not constants. Reconciler (`reconcile.server.ts`, `reconcileRules.ts`, run after each sync pass): incremental by `Updated At` every 5 min for Leads and Suppressions, 15 min for others, a full pass every 24 h that also finds rows deleted in Baserow and records Baserow never had; it sets `last_reconciled_at`, so the email freshness pause is now live for an organization whose sync is on (switched-off workspaces and tables the sync does not cover are ignored). Repeated conflicts update the open one. Sync health shows each table's last check and a paused circuit. Monitoring (`src/lib/monitoring/`; platform job `monitoring-checks`, every minute, production only, `PAUSE_MONITORING`): stuck sends (> 5 min), uncertain emails (> 30 min) and manual review, duplicate sends, dead letters (sync and inbound events), worker heartbeats (each loop beats; > 2 min silent), suppression freshness, Baserow backlog (> 10,000 rows or 24 h, or a circuit open 15 min), database connections (> 80 %), storage, WAL archiving, failing credentials (Baserow, mailboxes). Settings → Monitoring: an organization's owners and admins see theirs; the platform operator also sees platform checks and every organization's problems. `scripts/e2e/baserow-limits.ts`, 19 checks; `baserow-sync.ts` shares its fake Baserow (`scripts/e2e/fakeBaserow.ts`). **Not done:** alerts are stored and written to the server log only, never emailed (no live email in this work); the tenant isolation test stays a deploy gate, not a runtime check; backups cannot be checked from the app (WAL archiving only, via `pg_stat_archiver`); storage is checked only when `DB_STORAGE_LIMIT_MB` is set; the reconciler's drift count covers created, flagged and deleted rows, not plain field updates) | critical |
| 9 | Imports & lists | **done**, with the gaps below (`scripts/create-lead-lists-imports.ts`: `lead_lists`, `lead_list_memberships`, `import_chunks`; `import_runs` gains status, target, list, counts, file hash and size, headers, report, version). Upload (`/api/imports`, `src/lib/imports/runs.server.ts`) parses the file once (`parse.ts`, 20 MB / 50,000 rows), stores it as 250-row chunks and flags a file whose hash was already imported; nothing is written until a person maps it. The wizard (`src/components/leads/ImportWizard.tsx`, Leads → Import) maps file columns onto Leads, Companies or Suppressions by drag and drop (a select beside each field for keyboard use), custom lead fields included (`mapping.ts`, pure, shared with the worker), optionally into a new or existing list, then follows progress; closing never stops a run. The worker (`worker.server.ts`, a 2 s in-process loop, `PAUSE_IMPORTS`) claims one chunk at a time (`SKIP LOCKED`, 120 s lease, 5 attempts with backoff) and commits its people, identities, custom values and memberships in ONE transaction, a savepoint per row; a replayed chunk adds nothing. Two imports of the same lead serialize on the identity advisory locks, so the second links to the first (a unique clash retries the chunk). Counts: added, already there, skipped (with the sheet's row numbers, first 200), to review (new people with an open duplicate review). Cancel keeps what was committed; uploads not started in 24 h expire. Lists (`src/lib/leads/lists.server.ts`, `/api/leads/lists`): unique per organization by lowercased name; the People page filters by list and adds a selection to a list. Baserow: Lead Lists is two-way (rename, description; created in Baserow → created here), Import History push-only, Leads gain "Lead Lists" (links). Table 844: `scripts/copy-local-baserow-table-844.ts --org <id> [--apply]` (`src/lib/imported-leads/copyTable.server.ts`) copies the export into the organization's Imported Leads table and remaps `lead_research`, `initial_research_approvals`, `initial_outreach_emails` and `people.raw.campaignBaserow`; dry run by default, idempotent. Proof: `scripts/e2e/imports-lists.ts` (18 checks, fake Baserow), `mapping.test.ts`. Gaps: the 844 copy has NOT been applied to live Cloud (the local database holds one research record for it, in the initial organization); "any registered table" is the three lead-database targets, not arbitrary Baserow tables; the older `/api/leads/people/import` route stays for API callers | high |
| 10 | Analytics | **done**, with the gaps below (`scripts/create-analytics-tables.ts`: `email_events`, `email_engagement`, `campaign_daily_metrics`, `api_usage_daily`; engagement backfilled from `emailit_opened_at` / `emailit_clicked_at`). Emailit deliveries (`emailit/worker.ts` `delivery()`, the webhook now passing the event id, time and bot marker) call `recordEmailEventSafely` (`src/lib/analytics/events.server.ts`; never breaks a send): the event is stored once per provider event id, the email's "first … at" moves only earlier (LEAST), and the days that changes are recomputed in the same transaction, both days when a late event moves it (`affectedDays`, `rules.ts`). Machine opens are counted and flagged (`machine_open_count`). One writer, `refreshCampaignDays` (`metrics.server.ts`, per-organization advisory lock), makes a day equal its sources: sent from `outreach_emails`, delivered / opens / clicks from engagement, bounces from the first bounce event, replies = an inbound email attributed to the latest email sent to that person before it, once per email, positive by that reply's current classification (interested, customer), unsubscribes and meetings attributed the same way, a meeting cancelled before its start removed; rows with no activity are zeroed, never deleted. `api_usage_daily` sums `api_usage_events` (errors = not success/completed; USD or unstated cost). Platform jobs `analytics-refresh` (10 min, yesterday and today) and `analytics-rebuild` (02:30 UTC, 35 days), production only, `PAUSE_ANALYTICS`; `scripts/rebuild-analytics.ts --from --to [--org]` rebuilds any range. Baserow: Daily Analytics (`daily:<campaign>:<channel>:<day>`, linked to its campaign) and API Usage (`usage:<provider>:<action>:<day>`) push-only. Row limit (§7): a create reserves one of the workspace's rows (`rows_used`, reset by the structure check) and is blocked `row_limit` once a known `row_limit` is reached; updates continue; `PATCH /api/baserow/sync/workspaces {purpose, rowLimit}` (Settings → Baserow, "Set row limit", "x of y rows") requeues held creates; monitoring `baserow.row_limit` warns at 90%, critical at the limit. Proof: `scripts/e2e/analytics.ts` (13 checks, fake Baserow), `rules.test.ts`. Gaps: only the email channel has sources (LinkedIn, WhatsApp, calling and social rows have the shape, not the data); Gmail-sent mail has no delivery events; a reply is attributed to an email by person and time, not by thread; a stage changed without a classification does not move positive replies; the first backfill beyond 35 days needs `scripts/rebuild-analytics.ts`; the row limit is entered by hand (Baserow's API does not report it) | high |
| 11 | Schema migrations | **done**, with the gaps below (`scripts/add-baserow-schema-conversions.ts`: `baserow_schema_migrations.kind` gains `conversion` and the columns `table_key` / `field_key`; new `baserow_field_backups`). The sync checks every field it reads or writes against Baserow's live fields (`liveFieldProblem`, `structure.ts`): a required or system field missing, renamed or of the wrong type pauses the table (`TablePaused`, `engine.server.ts`; pushes go to `retry_wait` with `table_paused`, retried every 5 min with the attempt refunded, inbound events held the same way), and an optional one is left out of the sync instead of being read as empty; a renamed field is named so the person can rename it back. Fix automatically (`fixWorkspaceStructure`) now repairs what it recreates (`src/lib/baserow/sync/repair.server.ts`): a recreated field on a table with rows is refilled from PostgreSQL when the sync carries it (its base is cleared and every record re-pushed), and reported as lost when only Baserow held it (`lost` on the run, shown under Last fix); a recreated table is remapped (old row ids forgotten, held pushes reopened, webhook replaced, every record re-pushed); after any check a table whose problems are gone resumes at once. Versions: a blueprint lists its `changes`; `pendingUpgrade` shows them ("Upgrade to v2" in Settings → Baserow); only a verified Fix (no actions left, status ok or missing optional fields) stamps `blueprint_version`, recorded as kind `upgrade`. Guided conversion (`src/lib/baserow/conversion.ts` pure, `conversion.server.ts`, `POST/GET /api/baserow/structure/[purpose]/convert`, "Convert…" beside a wrong-type field that Fix skips because the table has rows): the preview reads every row and shows what converts, what is empty and what would be lost (with examples), changing nothing; applying requires the preview's token (409 if values changed), backs up every non-empty value (`baserow_field_backups`, with the entity id), changes the type, writes the converted values, reads them back, re-checks the field, and resumes and refills the table when the sync carries it. Proof: `scripts/e2e/baserow-schema-migrations.ts` (17 checks, fake Baserow), `conversion.test.ts`. Gaps: the sync still reads fields by name, so a renamed required field pauses the table until it is renamed back (Fix does not rename it); conversions read at most 25,000 rows and do not convert link fields; restoring from `baserow_field_backups` is by hand; the shipped blueprints are all still version 1, so no real upgrade has run (the path is proven by raising the version in the e2e) | high |
| 12 | Recovery & offboarding | **done**, with the gaps below (runbook: `docs/baserow-cloud/recovery.md`; `scripts/create-recovery-offboarding-tables.ts`: `recovery_holds` (one open at a time), `tenant_deletion_jobs` and `tenant_deletion_resources`, platform tables with no foreign key to the organization). **Hold:** `src/lib/recovery/hold.server.ts` reads the open hold (watched every 15 s from instrumentation) and pushes it into `isMigrationControlPaused`, so every loop pauses; `RECOVERY_HOLD=true` holds before the database can be read. `src/lib/outbound/guard.server.ts` `assertOutboundAllowed()` sits in the senders themselves (Gmail, Emailit, Unipile LinkedIn and WhatsApp, station messages, calls, social publishing), so manual, API and MCP sends refuse too; held Emailit scheduled replies stay unclaimed. **Recovery run:** `src/lib/recovery/recover.server.ts` + `scripts/recover-after-restore.ts` (`--hold`, dry run, `--apply`, `--deleted-orgs`): Gmail Sent since the restore point (`listSentSince`) and Emailit outbound per recipient are matched by the send-id header / meta; a known claim is settled, a lost send recorded and its lead moved on, a provider message already recorded never placed again, an address with several sending leads held as `manual_review`; Emailit delivery status re-applied (bounces, complaints, unsubscribes suppress) and inbound re-read; Baserow Suppressions and Do Not Contact read back (adds only); the hold is released only when nothing blocked. **Backups:** `scripts/backup-database.ts` (pg_dump custom format, AES-256-GCM streamed, sha256 sidecar, `BACKUP_ENCRYPTION_KEY` refused if it reuses another secret, libpq env so no password in argv, 30-day prune), `scripts/restore-drill.ts` (verify, decrypt, restore into a disposable database, hold, ledger replay, contract check), `scripts/check-foreign-keys.ts`. **Offboarding:** `POST /api/organization/deletion` (owner, exact name; never the operator organization) closes the organization at once (auth context `ORGANIZATION_DELETING`, API keys, MCP, outbound guard); `src/lib/offboarding/jobs.server.ts` runs the 11 steps of `steps.ts` in the §3.9 order, resumable and leased, 5 failures → `failed`; platform job `tenant-deletion` (2 min, production, `PAUSE_TENANT_DELETION`), `scripts/run-tenant-deletion.ts`. External resources (`external.server.ts`): Baserow workspace deleted only when authorized (password connection) else disconnected, Baserow and Unipile webhooks, R2 recordings and browser profiles; each verified. PostgreSQL (`postgres.server.ts`): the deletion order is derived from the database's foreign keys (composite ones by their identifying pair), cycles broken by nulling a nullable key or deleted in one statement, user triggers off inside each transaction, FK enforcement on; every table checked empty; users in no other organization go too. Evidence (counts, ids, times) stays on the job; a JSONL ledger outside the database (`TENANT_DELETION_LEDGER`, `ledger.ts`) is replayed after a restore. Proof: `scripts/e2e/recovery-offboarding.ts` (19 checks), `recoveryHold.test.ts`, `ledger.test.ts`, and a local drill on 12 Dec 2026 (it found 275 FK-violating rows in the disposable test database left by older e2e cleanups that run with `session_replication_role = replica`; removed there; the local development database had none). Gaps: PITR, WAL archiving and the standby are the database host's (runbook only, not configured here); Gmail mail without our send header is not imported into the CRM (those people's automatic follow-ups are taken back instead); LinkedIn and WhatsApp sends after the restore point are not reconciled; Emailit lookup is per sending recipient, 100 results each; the deletion takes brief ACCESS EXCLUSIVE locks (trigger disable) per batch; an organization's own Langfuse, Gmail, Emailit and Zernio accounts are left to it (only our keys are dropped); no UI for requesting deletion yet (the route and script only) | critical |
| 13 | Failure and load testing | **done**, with the gaps below. [scenarios.md](scenarios.md) maps each of the 30 scenarios to the script and check that prove it; `scripts/e2e/run-scenarios.ts` runs them all on a local disposable database (13 scripts). New: `failure-scenarios.ts` (#8, 16, 18, 21, 22, 24, 26, 27, 30, with `postgres-down-probe.ts`), `load-import.ts` (10,000 rows by two workers beside another organization's import, then the same file again; ~200 rows/s locally), a #29 check in `send-safety.ts`, and `cleanupOrganizations.ts` (FK-safe test cleanup through `deleteOrganizationRows`). Fixes the tests found: a refused Baserow sign-in (400) dead-lettered the row after one try; it is now an authentication failure that blocks the row, and new credentials or a working check release it (#8, #24). Pointing a workspace at another Baserow kept the old instance's row map, so nothing was copied; the move is refused while it syncs and forgets the old ids, webhook, cursors and queue (#16). Disconnecting now switches sync off first and cancels the queued pushes, with the count shown (#30). **Not done:** no live Baserow workspace was used (the fake only; 2FA and real rate limits unmodelled); #22 differs from the plan (an enrolled person cannot be deleted, so nothing is tombstoned); #17 is documentation only; #18 failover is infrastructure; the HTTP isolation test still needs a server and is not in the runner | critical |
| 14 | Production migration | **prepared and rehearsed, not run** (production is the operator's: no deploy and no production data from this work). Runbook: [rollout.md](rollout.md), covering backup, dry run, migrate then deploy, the pilot organization, the week's checklist, the rest, and the rollback ladder. `scripts/baserow-rollout.ts` runs the eleven migrations in order (dry run by default; `--confirm-host` for any non-local database; `--rollback`). `scripts/baserow-rollout-preflight.ts` is read-only and gives a platform verdict plus one per organization. Rehearsed on a copy of the local database: rollback to pre-Phase-1, forward, re-run, schema identical to the original, scenarios green. The rehearsal found that Phase 1's registration needs the later phases' columns; the runner creates its tables first and registers last. **To do (operator):** run it on production, pilot one organization for a week, then the rest | critical |
| 15 | Retire local Baserow | **local half done; VPS half prepared, not applied**. The local `agentsdr-baserow` was removed and backed up on 12 Dec. The VPS `baserow` service, its Caddy site and the VPS docs are removed by [phase-15/retire-vps-baserow.patch](phase-15/retire-vps-baserow.patch), kept off `main` because the VPS Baserow is Phase 14's rollback target. [phase-15/README.md](phase-15/README.md) holds the gate: Phase 14 stable for a week, the preflight's "Baserow in use" showing Cloud only, a rollback to the self-hosted instance tested, and a backup off the server. It also covers how to apply and undo the patch without losing the volume | final |

**12 Dec 2026, local development moved to Cloud early (at the owner's request).**
The local Docker Baserow (`agentsdr-baserow`, image 2.4.3, volume
`agentsdr-baserow-data`) is stopped and removed. It held 159 template
workspaces, 2 Stage 4 test fixtures and one real table: 844 "SDR" (16 leads,
"Protechsavvy's workspace"). The volume is backed up to
`~/Backups/agentsdr-baserow-data-2026-12-12.tgz` and table 844 is exported to
`~/Backups/local-baserow-table-844-SDR-2026-12-12.csv` for Phase 9.
localhost is no longer allowed by default: only when `BASEROW_LOCAL_ORIGIN` is
set. Imported Leads now defaults to Cloud. Settings → Baserow has **Connect all
workspaces**: Social Media's sign-in is copied server-side into a default
"Baserow Cloud" connection, assigned to Access, Leads & CRM and Campaigns &
Analytics, and every workspace is checked (`connectAllWorkspaces`). The VPS
`baserow` service and Caddy site are untouched; the rest of Phase 15 still waits for 14.

## 12. Scenarios

| # | Scenario | Answer |
|---|---|---|
| 1 | Baserow down | PostgreSQL read model, outbox, circuit, freshness rule |
| 2 | Rate limits | shared semaphore per quota group, batches, backoff |
| 3 | Send timeout | unique claim, frozen payload, idempotency key, reconcile, manual review |
| 4 | Several servers | SKIP LOCKED, lease fencing, one outbox row per entity |
| 5 | Row limit | creates blocked per workspace, aggregated analytics, alerts |
| 6 | Field / table changed | field ids, structure check, pause, repair + refill from PostgreSQL |
| 7 | Kuma builds it differently | blueprint comparison, Fix automatically |
| 8 | Password / 2FA change | database tokens for sync; separate provisioning login |
| 9 | Key leak | secrets never in Baserow; rotation history; redacted logs; audit |
| 10 | Edits mid-campaign | campaign revisions; suppression service |
| 11 | Duplicates | identity registry, unique indexes, review queue |
| 12 | Big imports | chunks, checkpoints, identities in the chunk transaction |
| 13 | Many customers | `inOrg`, isolation test, per-connection limits, tenant fairness |
| 14 | Customer deletion | deletion job, per-resource verification, backups age out |
| 15 | Blueprint upgrade | versioned additive migrations, verified |
| 16 | Self-hosted Baserow | a second connection; copy, remap, re-register webhooks |
| 17 | Data location | disclose Baserow (Cloud hosted in Germany), PostgreSQL host, Emailit, Gmail, OpenRouter and model providers, Zernio, R2 |
| 18 | PostgreSQL down | standby / failover; workers stop claiming |
| 19 | Restored from an older backup | recovery run before sending (§8) |
| 20 | Two workers, one Baserow row | one outbox row per entity, fencing, uncertain → reconcile, stale-write repair |
| 21 | Older webhook after newer | `remote_modified_at` check |
| 22 | Lead deleted mid-outreach | tombstone, cancel sends and enrollments |
| 23 | Prompt changes mid-campaign | revisions + prompt versions on drafts and sends |
| 24 | Encryption key lost | key stored apart and backed up; otherwise every connection is re-entered |
| 25 | One customer floods workers | per-organization caps per tick |
| 26 | Baserow down for a week | bounded outbox, alerts, full reconcile |
| 27 | Customer edits AgentSDR ID | not applied; restored from the row map; Sync health |
| 28 | Same lead in two simultaneous imports | identity insert in the same transaction; the second links to the first |
| 29 | Email changed after a send timeout | the uncertain send's frozen payload |
| 30 | Disconnect during pending sync | connection marked disconnecting; its outbox rows `blocked`, then cancelled with a count shown |

## 13. Notes

- Both external reviews of 12 Dec 2026 are folded in (revision 4: fifteen issues; revision 5: ten corrections plus monitoring). Its index list was
  checked against the code: `outreach_emails` is already unique on
  (lead_id, step_number); there is no `step_id`.
- Baserow Cloud subscriptions are per workspace and Cloud data is hosted in
  Germany, per Baserow's documentation as cited by the review.
- To confirm in Phase 0: Emailit's list filters (the review read them as
  recipient, sender, subject, status, date, key and domain, no metadata) and
  whether our metadata comes back on a listed email; Baserow Cloud's
  concurrency grouping.
- Baserow writes cannot be conditional, so sync guarantees eventual
  convergence with stale-write detection and repair, not prevention.
- Row-level security stays optional: `inOrg` in every query plus the
  isolation test is the rule.

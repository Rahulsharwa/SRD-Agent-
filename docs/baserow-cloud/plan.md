# AgentSDR data architecture: PostgreSQL engine + Baserow workspace

Status: plan, revised 12 Dec 2026 (fourth version, after the external
technical review). Nothing below is built yet.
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
- `baserow_sync_outbox`: one row per (org, table registry id, entity id), not per change. `desired_version`, `claimed_version`, `completed_version`, `lease_version`, `lease_until`, operation (upsert / delete), status (`pending`, `processing`, `synced`, `retry_wait`, `conflict`, `blocked`, `dead_letter`), attempts, next attempt, error code. Index (next_attempt_at, id) where status in (`pending`, `retry_wait`).
- `baserow_sync_conflicts`: entity, field, base value, AgentSDR value, Baserow value, rule applied or `needs_person`, resolved by / at.
- `baserow_reconcile_cursors`: table registry id → last `updated_on` cursor, last full compare, rows checked, drift found.
- `baserow_sync_state`: per connection: circuit (closed / open / half-open), open until, last success.
- `baserow_rate_slots`: shared semaphore per connection (slot, holder, lease until).

**Outbox algorithm (no stale overwrite).**
1. A change bumps the entity `version` and upserts its outbox row with `desired_version = greatest(desired_version, version)` in the same transaction.
2. A worker claims with SKIP LOCKED: `claimed_version = desired_version`, `lease_version = lease_version + 1`, `lease_until`. One row per entity means one worker per entity at a time.
3. It builds the payload from **current** state and writes only the AgentSDR-owned fields that differ from `last_synced_values`, after comparing the Baserow row's current values with `last_synced_values`; a field changed on both sides is resolved by §5.
4. Acknowledge with `UPDATE … SET completed_version = claimed_version … WHERE lease_version = <mine>`; zero rows means the lease was lost and the result is discarded. If `desired_version > claimed_version`, the row returns to `pending`.
5. An uncertain write re-reads the row (or searches by `AgentSDR ID` for a create) before anything else touches that entity.
6. After the retry budget → `dead_letter`. Schema, permission, credential or row-limit errors → `blocked`, resumed when the cause is fixed. Settings → Baserow → **Sync health** shows pending, blocked, conflicts and dead letters, with Retry / Resolve.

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
- A change while Active is saved as a new revision. On approval, leads that have not had their first email move to it; leads mid-sequence keep theirs unless the person chooses "apply to everyone not yet sent" (shown with the count).

### 3.5 Execution

- `outreach_send_attempts`: email id, attempt number (unique per email), worker, lease version, idempotency key, payload hash, started / finished, provider status, error, outcome (`accepted`, `rejected`, `uncertain`).
- `outreach_emails.status` gains `uncertain` and `manual_review`. The recipient, subject, body and payload hash of an uncertain send are frozen: a later email change on the lead does not alter what is reconciled or replayed.
- `lease_version bigint` on the lease-based job tables; completion checks it.
- Tenant fairness: workers take at most N items per organization per tick (a Sending rule), so one large customer cannot fill every slot.

### 3.6 Imports

- `import_runs` gains status, target table registry id, target list id, total / processed / inserted / duplicate / invalid / review counts, file reference, file hash (the same file uploaded twice is flagged).
- `import_chunks`: (run, chunk number) unique, start / end row, status, attempts, checkpoint. Each chunk commits people, identities and memberships together, so a replayed chunk finds its own rows and adds nothing.

### 3.7 Analytics

- `email_events`: email id, campaign id, channel, provider event id (unique per provider), type (delivered, opened, clicked, bounced, complained, unsubscribed, replied), occurred at, received at, metadata. Index (org, campaign, occurred_at).
- `email_engagement`: one row per email: first delivered / opened / clicked / replied at, open count, click count. Unique metrics come from a "first … at" becoming set, never from counting events.
- `campaign_daily_metrics`: unique (org, campaign, channel, date in the organization's time zone): sent, delivered, unique opens, unique clicks, replies, positive replies, bounces, unsubscribes, meetings. Incremented when a "first" is set; a late event counts on the day it occurred; a nightly job can rebuild any range from `email_events` + `email_engagement`.
- Counting policy: unique open = an email with a first open; a reply counts once per email; positive = interested, meeting request or referral; a meeting counts when booked. Machine opens are flagged, not dropped.

### 3.8 Security and audit

- `credential_versions`: provider row, version, masked value, rotated at / by, revoked at.
- `audit_events`: actor, action, target, details, at. Index (org, created_at). Every suppression change, cancellation, credential change, conflict resolution and deletion writes one.
- Logs redact credentials, tokens and email bodies (`src/lib/social/redact.ts` is the pattern).

### 3.9 Offboarding

- `tenant_deletion_jobs`: org, requested by, status, step.
- `tenant_deletion_resources`: job, resource, status, verified at. Order: disable sending → cancel jobs → stop sync → revoke credentials → disconnect (or delete, only if authorized) Baserow workspaces → delete rows children-first → backups age out under the retention policy.

## 4. Baserow: workspaces and tables

| Workspace | Tables | Direction |
|---|---|---|
| **AgentSDR Access** (admins) | Connections, Team Access (one row per person and workspace), Workspace Registry, Sync Health, Audit Log | PostgreSQL → Baserow only |
| **AgentSDR Leads & CRM** | Leads, Companies, Lead Lists, Import History, CRM Pipeline, Notes & Tasks, Suppressions | both ways, field ownership §5 |
| **AgentSDR Campaigns & Analytics** | Campaigns, Sequence Steps, Enrollments, Emails, Replies, Meetings, Comments, Daily Analytics, API Usage | PostgreSQL → Baserow, plus Campaigns / Steps (while Draft) / Comments back |
| **Social Media** | the n8n content table (unchanged) + Dispatches | as today (`src/lib/social/mapping.ts`): n8n writes content, AgentSDR approves, Zernio publishes, PostgreSQL keeps analytics; moved onto the shared outbox |

**System fields on every synced table:** `AgentSDR ID` (immutable, the
PostgreSQL id), `AgentSDR Version`, `Created At`, `Updated At`. Append-only
tables (Audit Log, Daily Analytics, API Usage) keep `AgentSDR ID` and
`Created At`; their ID is deterministic (`<campaign>:<channel>:<date>`), so a
retried create finds the existing row. Hashes, cursors and retry state stay
in PostgreSQL. Social Media keeps its own identities (`Asset ID`,
`Dispatch ID`).

`AgentSDR ID` is checked on every inbound change: a row whose ID was edited,
blanked or duplicated is not applied, goes to Sync health, and the value is
restored from `baserow_row_map`.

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

Every entry point calls one function (`suppress(target, reason, source, actor)`):

| Entry point | Scope |
|---|---|
| Leads → Do Not Contact ticked | person |
| Leads → Lead Status = Do not contact | person |
| CRM Pipeline → Stage = Do not contact | person |
| Suppressions row added | address |
| Unsubscribe link, bounce, complaint, AI classification | address (bounce) or person (unsubscribe, complaint, stop) |
| AgentSDR UI, API, MCP | as chosen |

It writes `crm_person_contact_policies` (person) or `outreach_suppression_list`
(address), stops active enrollments, cancels unsent drafts and scheduled
sends, writes `audit_events`, and enqueues Baserow updates so all four places
show the same state.

- A person-level stop survives an email change; an address-level suppression stays with that address.
- Unticking or deleting in Baserow never restores outreach. Clearing needs an admin in AgentSDR (audited); then the Baserow fields are rewritten.
- **Freshness:** if Leads, CRM Pipeline or Suppressions has not been reconciled for more than `baserowFreshnessMinutes` (Sending rule, **default 15**), sending pauses for that organization with a visible reason and resumes after a successful reconcile. Organizations that never edit suppression in Baserow can raise it.

## 6. Key flows

**Send an email** (exists; hardened):
1. Claim: insert `outreach_emails` (unique lead + step) with the exact recipient, subject, body, revision and draft id.
2. Re-check enrollment, suppression (§5.1), consent, campaign active, freshness.
3. Insert `outreach_send_attempts`; call Emailit with `Idempotency-Key = email id`.
4. Accepted → provider ids, advance the enrollment, enqueue the Baserow sync, in one transaction.
5. Timeout → `uncertain`; reconcile; replay the **frozen** payload with the **same** key only within 24 h and only if still permitted; otherwise `manual_review`. Never a new key.
   Confirm first what Emailit's email-list API allows: it needs a full-access key, and filtering by our metadata may not be possible (fallback: list by recipient and time window, or go to `manual_review` sooner).

**Sync out / in, imports:** §3.2, §3.6.

**Baserow down:** circuit opens after 5 transient failures; pages read
PostgreSQL with "Baserow last synced 10:42"; sending continues subject to
freshness; the outbox drains on recovery. Down for days: the outbox holds one
row per entity, so it is bounded by changed entities, not changes; alerts at
10,000 pending rows or 24 h oldest; full reconcile on recovery.

## 7. Rate limiting and errors

8 shared slots per Cloud connection (Cloud allows 10 concurrent), batches up
to 200 rows, backoff 2 s doubling to 5 min with jitter, `Retry-After`
respected, circuit after 5 failures, half-open after 30 s. All are Sending
rules (`src/lib/channels/rules.ts`). Confirm whether Cloud's limit is per
account or per workspace before relying on 8.

| Error | Outbox status | Action |
|---|---|---|
| 400 invalid value | rest of batch retried | batch split; that row `dead_letter` with the reason |
| 401 | `blocked` | connection paused: "Baserow sign-in failed" |
| 403 | `blocked` | table paused: permission message |
| 404 table / field | `blocked` | structure check runs |
| 429, 5xx, timeout | `retry_wait` | backoff; circuit; uncertain writes re-read first |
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

## 9. Schema management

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

## 10. Execution phases

| # | Phase | Main work | Priority |
|---|---|---|---|
| 0 | Audit and documents | §2; this revision; confirm Emailit list filtering and Baserow limit scope | critical |
| 1 | Connections | shared client from `social/baserow.ts`; connection records per purpose with a default; `social-baserow` stays Social's connection; health; `credential_versions`; masked mirror to Access | critical |
| 2 | Blueprints & registry | 4 blueprints with system fields; registry tables; structure check; Fix automatically; Kuma prompt generator; Settings → Baserow | critical |
| 3 | Isolation & credentials | new tables in the registry + contract check; isolation e2e covers Baserow routes; log redaction | critical |
| 4 | Identities & suppression | `lead_identities` backfill; duplicate reviews; the suppression service with its Baserow entry points; freshness rule | critical |
| 5 | Campaign revisions | `outreach_campaign_revisions` backfilled; revision on enrollments and emails | critical |
| 6 | Queue fencing & send safety | `lease_version`; `outreach_send_attempts`; `uncertain` / `manual_review`; frozen payloads; tenant fairness | critical |
| 7 | Outbox, inbox, conflicts | §3.2 algorithm; row map; conflicts; webhooks into `crm_webhook_events`; enqueue from every write path; Social onto it; Sync health page | critical |
| 8 | Limits & reconciliation | semaphore, backoff, circuit; 15 min incremental + nightly full; backlog alerts | critical |
| 9 | Imports & lists | chunked background imports; drag-and-drop mapping onto any registered table; lists + memberships; copy local table 844 (16 leads) and remap research `tableRef` / row ids | high |
| 10 | Analytics | `email_events`, `email_engagement`, `campaign_daily_metrics` with rebuild; Daily Analytics and API Usage rows; rows used per workspace | high |
| 11 | Schema migrations | version upgrades, guided conversions, verification | high |
| 12 | Recovery & offboarding | backups, PITR, restore drill, `recover-after-restore.ts`; deletion jobs | critical |
| 13 | Failure and load testing | disposable Postgres + Baserow workspace: the 30 scenarios in §11, 10,000-row import, second organization sees nothing | critical |
| 14 | Production migration | one organization first, then the rest; watch Sync health and sends for a week | critical |
| 15 | Retire local Baserow | only after 14 is stable and a rollback to local has been tested: back up, remove `agentsdr-baserow`, drop the VPS `baserow` service and Caddy site, update docs | final |

## 11. Scenarios

| # | Scenario | Answer |
|---|---|---|
| 1 | Baserow down | PostgreSQL read model, outbox, circuit, freshness rule |
| 2 | Rate limits | shared semaphore per connection, batches, backoff |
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
| 20 | Two workers, one Baserow row | one outbox row per entity, fencing, conditional acknowledge |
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

## 12. Notes

- The external review of 12 Dec 2026 is folded in. Its index list was
  checked against the code: `outreach_emails` is already unique on
  (lead_id, step_number); there is no `step_id`.
- Baserow Cloud subscriptions are per workspace and Cloud data is hosted in
  Germany, per Baserow's documentation as cited by the review.
- To confirm before Phases 6 and 8: Emailit list filtering by metadata;
  whether Baserow Cloud's concurrency limit is per account or per workspace.
- Row-level security stays optional: `inOrg` in every query plus the
  isolation test is the rule.

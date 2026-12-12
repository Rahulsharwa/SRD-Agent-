# AgentSDR data architecture: PostgreSQL engine + Baserow workspace

Status: plan, revised 12 Dec 2026 (third version). Nothing below is built yet.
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
    B --> C[(PostgreSQL)]
    C --> D[Job queues]
    C --> E[Baserow sync outbox]
    D --> G[Workers]
    G --> H[Emailit / Gmail]
    G --> I[OpenRouter, research, discovery]
    E --> K[Sync worker]
    K --> L[Rate limiter + circuit breaker]
    L --> M[(Customer Baserow Cloud)]
    M --> N[Baserow webhook] --> O[Sync inbox] --> C
    P[Reconciler every 15 min / nightly] --> M
    P --> C
```

| Lives in | What |
|---|---|
| PostgreSQL only | sign-in, organizations, members; send claims, queues, locks, leases; idempotency keys; rate-limit state; sync outbox / inbox / row map; schema registry; raw email events; encrypted secrets |
| PostgreSQL **and** Baserow | leads, companies, CRM stages, campaigns, steps, enrollments, emails sent, replies, meetings, suppressions, daily analytics |
| Baserow only | customer's own extra fields, views, comments and notes they add by hand (read back when the blueprint knows the field) |

Secrets: **encrypted in PostgreSQL**, as today (`grid_provider_credentials`,
AES-256-GCM with `INTEGRATION_CREDENTIALS_KEY`). Baserow shows only a masked
hint (`sk_…4f2a`), status and last check. This replaces the earlier idea of
storing readable keys and passwords in Baserow; the Kuma prompts are updated.

## 2. What already exists (reuse, do not duplicate)

The audit of the current schema (12 Dec 2026, 144 tables) against the
proposed architecture:

| Proposed | Already in AgentSDR | Gap to close |
|---|---|---|
| organizations | `organizations`, `members`, `teams` (Better Auth) | none |
| baserow_connections, credential_ref | `grid_providers` + `grid_provider_credentials` (encrypted, per organization); two Baserow rows today (`social-baserow`, `v2-provider-baserow`) | merge into one connection; health columns (failures, last sync) |
| credential_registry | same; masked hint + last check in `config` | rotation history (`credential_versions`) |
| workspace / table / field registry, schema_migrations | none (Social keeps a field mapping in `social_settings.mapping`) | **new** |
| leads, companies | `people` (unique org + lower(email), org + linkedin_url), `companies` (unique org + domain), `entity_columns` custom fields | `version`, `baserow_synced_at` |
| lead_identities | the `people` unique indexes; `discovery_identity_keys` (hashed, Lead Discovery only); `identityKeys()` in imports | **new** `lead_identities` + `lead_duplicate_reviews` for name + company and conflicting matches |
| suppression_list | `outreach_suppression_list` (unique org + email); `crm_person_contact_policies` (Do Not Contact); checked again right before every send (`scheduler.ts`) | freshness rule for Baserow edits (§5) |
| campaign_enrollments | `outreach_leads` (unique person + campaign) | `version` |
| email_sends | `outreach_emails`: unique (lead, step) is the send claim, subject/body persisted before the call; DNC and suppression re-checked after the claim | explicit `uncertain` → reconcile → `manual_review` path for Emailit |
| provider idempotency | Emailit `Idempotency-Key` = the `outreach_emails` row id (`emailit/api.ts`); CRM sends use `crm_send_attempts` with one-terminal-state index; Gmail sends reconciled from Sent (`sendReconcile.ts`) | replay rule: same key only inside Emailit's 24 h window |
| send_attempts | `crm_send_attempts` (CRM); campaign sends keep only an `attempts` count | **new** `outreach_send_attempts` |
| jobs queue | several Postgres queues with `FOR UPDATE SKIP LOCKED`: `crm_jobs`, `grid_jobs`, `outreach_generation_jobs` (heartbeat leases), Emailit worker, `station_message_jobs`; `scheduled_job_runs` slot claims for the in-process scheduler | lease fencing (`lease_version`); a `baserow_sync` queue; no big unified rewrite |
| sync_outbox | `social_outbox` (one pending row per target, lease, backoff) | **generalize** to `baserow_sync_outbox`, move Social onto it |
| sync_inbox | `crm_webhook_events` (unique org + provider_event_key, retries) | reuse with `source = 'baserow'` |
| sync_entity_mapping | `social_dispatches.baserow_row_id`; research `tableRef` + row id | **new** `baserow_row_map` |
| rate limiter, circuit breaker | per-call timeouts only | **new** |
| import_jobs / chunks | `import_runs` (mapping, stats); imports run inside the request (5 MB, row cap) | background chunks, progress |
| email_events | `outreach_emails.emailit_opened_at / clicked_at`, raw Emailit webhooks | **new** `email_events` |
| campaign_daily_metrics | computed by queries on each page load | **new** roll-up table |
| api usage | `api_usage_events` | daily roll-up to Baserow |
| audit log | `crm_events` (CRM) | **new** `audit_events` for settings, keys, sync |
| row-level security | app-level `inOrg()` everywhere, isolation test script | optional later; keep `inOrg` as the rule |

## 3. PostgreSQL: new tables and columns

All new tables are scoped (`organization_id uuid NOT NULL REFERENCES
organizations(id)`), classified in `src/lib/tenancy/registry.ts`, listed in
`OWNED_TABLES`, created by a `scripts/*.ts` migration with `IF NOT EXISTS`,
and described in a Drizzle `schema.ts`.

**Baserow registry** (`src/lib/baserow/schema.ts`)
- `baserow_workspaces`: connection (grid provider id), purpose (`keys`, `leads_crm`, `campaigns`, `social`, custom), Baserow workspace id, database id, blueprint key + version, status, last structure check.
- `baserow_tables`: workspace, logical key (`leads`, `emails`, …), Baserow table id, sync direction (`push`, `pull`, `both`), sync status, last sync.
- `baserow_fields`: table, logical key (`email`, `do_not_contact`), Baserow field id, expected type / options, actual type, required, validation status. Unique (table, logical key). Field ids, not names, drive reads and writes.
- `baserow_schema_migrations`: from / to blueprint version, detected differences, plan, status, applied at.

**Sync** (`src/lib/baserow/schema.ts`)
- `baserow_sync_outbox`: table key, entity id, entity version, operation (upsert / delete), status, attempts, next attempt, lease until, error code. Unique pending (org, table key, entity id): a burst collapses to one write from current state.
- `baserow_row_map`: (org, table key, entity id) → Baserow row id, last synced version, last synced hash, last synced at. Unique both ways.
- `baserow_sync_state`: per organization: circuit state (closed / open / half-open), consecutive failures, open until, last success, last reconcile cursor per table, rows used per workspace.
- `baserow_rate_slots`: the shared semaphore (org or Baserow account, slot number, holder, lease until): 8 slots per Cloud account, shared by every server.

**Leads**
- `lead_identities`: person id, type (`email`, `linkedin`, `name_company`), normalized value. Unique (org, type, value) where type in (`email`, `linkedin`).
- `lead_duplicate_reviews`: candidate, matched person ids, reason (name + company, email and LinkedIn point to different people), status.
- `people`, `companies`, `outreach_campaigns`, `outreach_leads`: add `version bigint NOT NULL DEFAULT 1` (bumped on every change) for sync and stale-write protection.

**Execution**
- `outreach_send_attempts`: email id, attempt, worker, idempotency key, started / finished, provider status, error, outcome (`accepted`, `rejected`, `uncertain`).
- `outreach_emails.status` gains `uncertain` and `manual_review` (today a lost response stays `scheduled` and is reconciled; make it visible).
- `lease_version bigint` on the job tables that use leases; a stale worker cannot complete a job it no longer owns.

**Imports**
- `import_runs` gains status, total / processed / inserted / duplicate / invalid / review counts, target table key, file reference.
- `import_chunks`: run, number, start / end row, status, attempts, checkpoint.

**Analytics**
- `email_events`: email id, campaign id, provider event id (unique), type (delivered, opened, clicked, bounced, complained, unsubscribed), at, metadata. Monthly partitions later if volume needs them.
- `campaign_daily_metrics`: (org, campaign, date) unique: sent, delivered, unique opens, unique clicks, replies, positive replies, bounces, unsubscribes, meetings. Updated by increments.

**Security**
- `credential_versions`: provider row, version, masked value, rotated at, rotated by, revoked at.
- `audit_events`: actor, action, target, details, at.

## 4. Baserow: workspaces and tables

| Workspace | Tables | Synced from |
|---|---|---|
| **AgentSDR Access** (admins) | Connections (provider, status, key hint, last check, result), Team Access, Workspace Registry, Audit Log | PostgreSQL → Baserow only |
| **AgentSDR Leads & CRM** | Leads, Companies, Lead Lists, CRM Pipeline, Notes & Tasks, Suppressions | both ways, field ownership §5 |
| **AgentSDR Campaigns & Analytics** | Campaigns, Sequence Steps, Enrollments, Emails, Replies, Meetings, Comments, Daily Analytics, API Usage | PostgreSQL → Baserow, plus Campaigns / Steps / Comments edits back |
| **Social Media** | Content, Dispatches (as today) | as today, moved onto the shared outbox |

Every synced table has `AgentSDR ID` (the PostgreSQL id) so an uncertain
create is found before it is repeated. Cross-workspace references are
`Lead ID` text plus readable copies (Baserow links work only inside one
database). Per-event analytics never go to Baserow: a 30-day campaign is 30
Daily Analytics rows, not hundreds of thousands of events.

Row budget per campaign of N leads and S steps ≈ N (enrollments) + N×S
(emails) + replies + days. Watch it per workspace (subscriptions and row
limits are per workspace).

## 5. Who owns which field

| Field | Authority | Notes |
|---|---|---|
| Lead name, title, company details, custom fields | Baserow | edits flow in; AgentSDR edits flow out |
| Lead email | Baserow, after validation | a changed address applies from the next unsent step |
| Do Not Contact, unsubscribe | **PostgreSQL suppression wins** | set from either side; never cleared by a Baserow edit alone |
| Campaign settings, steps, instructions | Baserow while Draft; frozen (versioned) at launch | later edits create a new version |
| Current step, next send, send status, provider ids, retries | PostgreSQL | read-only in Baserow |
| Analytics | PostgreSQL | Baserow gets daily summaries |
| CRM stage | both; last write wins by `version` | stage moves run through the CRM state machine |

Loop prevention: every outbound write carries the entity version; an inbound
webhook whose values equal the last synced hash is ignored.

**Baserow down + Do Not Contact.** A DNC ticked in Baserow cannot reach
AgentSDR while Baserow is down. Rule: unsubscribe links and the AgentSDR UI
write suppression directly (immediate). If the Leads table has not been
reconciled for more than `baserowFreshnessMinutes` (Sending rule, default 60),
sending pauses for that organization with a visible reason, and resumes after
a successful reconcile.

## 6. Key flows

**Send an email** (exists; hardened):
1. Claim: insert `outreach_emails` (unique lead + step) with the exact subject and body.
2. Re-check enrollment, DNC, suppression, consent, campaign still active.
3. Record an `outreach_send_attempts` row; call Emailit with `Idempotency-Key = email id`.
4. Accepted → store provider ids, advance the enrollment, enqueue the Baserow sync, all in one transaction.
5. Timeout → `uncertain`; reconcile by `meta.agentsdr_campaign_send_id` in Emailit's sent list; replay with the **same** key only within 24 h and only if still permitted; after that → `manual_review`. Never a new key.

**Sync out** (new): change + outbox row in one transaction → sync worker
takes leased batches (FOR UPDATE SKIP LOCKED) → acquires a rate slot →
batch create / update (≤ 200 rows) → updates `baserow_row_map`. Errors per
§7. Uncertain creates search by `AgentSDR ID` first.

**Sync in** (new): Baserow webhook → `crm_webhook_events` (deduplicated) →
worker applies only fields Baserow owns. Because webhooks are delivered one
at a time and Cloud drops calls past 5,000 pending, a reconciler also reads
rows changed since the last cursor every 15 minutes and compares every row
hash nightly.

**Import** (new): upload → `import_runs` → chunks of 500 → normalize →
in-file duplicates (hash set) → `lead_identities` lookup → insert
`people` + identities in one transaction → outbox → Baserow in batches of 200.
The browser can close; progress is on the import page.

**Baserow down**: circuit opens after 5 consecutive transient failures;
pages read PostgreSQL and show "Baserow last synced 10:42"; sending continues
(subject to the DNC freshness rule); the outbox drains on recovery.

## 7. Rate limiting and errors

- 8 shared slots per Cloud account (Cloud allows 10 concurrent; 2 kept for
  people using the API), batches up to 200 rows, backoff 2 s doubling to
  5 min with jitter, `Retry-After` respected, circuit after 5 failures,
  half-open check after 30 s. All in the Sending rules registry
  (`src/lib/channels/rules.ts`), not constants.

| Error | Action |
|---|---|
| 400 invalid value | that row fails with the reason; the batch is split and retried without it |
| 401 | connection paused: "Baserow sign-in failed" |
| 403 | table paused: permission message |
| 404 table / field | table paused; structure check runs |
| 429, 5xx, timeout | backoff; circuit evaluation; uncertain creates reconciled by AgentSDR ID |
| row limit | creates paused for that workspace; updates continue |
| type mismatch | that field's mapping paused; structure check shows it |

## 8. Schema management

Blueprints in code (`src/lib/baserow/blueprints/*.ts`, versioned) generate
the Kuma prompt, drive the structure check and the repair:

| Difference | Action |
|---|---|
| field or table renamed | keep using the id |
| optional field missing | offer to create |
| required field missing | pause that table's sync; Fix automatically creates it (values are not recovered) |
| select option missing | add it |
| wrong type | pause; guided conversion |
| table deleted | recreate, remap, resync from PostgreSQL |
| extra customer field | keep; never touched |
| new blueprint version | additive migration, recorded in `baserow_schema_migrations` |

Structural changes need the email + password sign-in (or a separate
provisioning login); day-to-day sync can run on database tokens.

## 9. Execution phases

| # | Phase | Main work | Priority |
|---|---|---|---|
| 0 | Audit | done: §2 | done |
| 1 | Connection & credentials | one Baserow connection per organization (`src/lib/baserow/client.ts` from `social/baserow.ts`); merge `social-baserow` + `v2-provider-baserow`; health columns; `credential_versions`; masked mirror to Access → Connections | critical |
| 2 | Blueprints & registry | 4 blueprints; registry tables; structure check; Fix automatically; Kuma prompt generator; Settings → Baserow (sign in, assign workspaces, check) | critical |
| 3 | Identities & suppression | `lead_identities` backfilled from `people`; duplicate reviews; DNC freshness rule; suppression synced both ways | critical |
| 4 | Queue hardening | `lease_version` fencing on lease-based queues; separate worker capacity so imports and sync never delay replies or sends | critical |
| 5 | Send safety | `uncertain` / `manual_review` states; `outreach_send_attempts`; Emailit reconcile by send id; 24 h replay rule; tests | critical |
| 6 | Outbox & inbox | `baserow_sync_outbox`, `baserow_row_map`, Baserow webhooks into `crm_webhook_events`; enqueue from every write path (people, companies, CRM, campaigns, enrollments, emails, replies, meetings, suppressions); move Social onto it; backfill command | critical |
| 7 | Limits & resilience | shared semaphore, backoff, circuit breaker, "last synced" banners; reconciler (15 min incremental, nightly full) | high |
| 8 | Import engine | chunked background imports; drag-and-drop mapping onto any registered table; Lead Lists rows; migrate local table 844 (16 leads) and remap research `tableRef` / row ids | high |
| 9 | Analytics & quota | `email_events` from Emailit / Gmail webhooks; `campaign_daily_metrics`; Daily Analytics + API Usage rows; rows-used per workspace with warnings | high |
| 10 | Schema migrations | blueprint version upgrades; guided type conversions | high |
| 11 | Offboarding | durable deletion job: disable → cancel jobs → stop sync → revoke credentials → disconnect (or delete, only if authorized) workspaces → delete tenant rows → verify | high |
| 12 | Failure testing | disposable Postgres + disposable Baserow workspace: Baserow down, 429 storm, timeout mid-send, two workers, crash mid-batch, row limit, field deleted, webhook flood, 10,000-row import, second organization sees nothing | before production |
| 13 | Retire local Baserow | back up and remove `agentsdr-baserow`; drop the VPS `baserow` service and Caddy site; update docs and `CLAUDE.md` | after 8 |

Phases 1–2 unblock everything; 3–5 can run beside 6; 12 runs again after
each phase that touches sending or sync.

## 10. Scenario coverage

| # | Scenario | Answer |
|---|---|---|
| 1 | Baserow down | PostgreSQL read model, outbox, circuit breaker, DNC freshness rule |
| 2 | Rate limits | shared semaphore, batches, backoff |
| 3 | Send timeout | unique claim, Emailit idempotency key, reconcile, manual review |
| 4 | Several servers | SKIP LOCKED queues, leases with fencing |
| 5 | Row limit | creates paused per workspace, nothing lost, aggregated analytics |
| 6 | Field / table changed | field ids, structure check, pause + repair |
| 7 | Kuma builds it differently | blueprint comparison, Fix automatically |
| 8 | Password / 2FA change | database tokens for sync; separate provisioning login |
| 9 | Key leak | secrets never in Baserow; rotation history; audit |
| 10 | Edits mid-campaign | webhook inbox, versions, suppression wins |
| 11 | Duplicates | identity registry, unique indexes, review queue |
| 12 | Big imports | chunks, background jobs, checkpoints |
| 13 | Many customers | organization isolation (`inOrg`, isolation test), per-customer Baserow, per-workspace quotas |
| 14 | Customer deletion | deletion job with per-resource progress |
| 15 | Blueprint upgrade | versioned additive migrations |
| 16 | Self-hosted Baserow | same client and registry; data migration + remap + webhook re-registration |
| 17 | Data location | disclose Baserow, PostgreSQL host, email and AI providers in customer terms |

## 11. Notes on the source document

- Its Postgres design matches what AgentSDR already has for execution;
  §2 maps each proposed table to the existing one so nothing is built twice.
- Emailit idempotency (24 h replay) is already used for campaign sends.
- Claims taken from it and not re-checked here: Baserow Cloud subscriptions
  being per workspace, Cloud data hosted in Germany. Confirm both with
  Baserow before relying on them in customer terms.
- Row-level security is optional: the codebase enforces organization scope
  in every query and proves it with `scripts/e2e/tenancy-isolation.ts`.

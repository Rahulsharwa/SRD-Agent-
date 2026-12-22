# Baserow vs PostgreSQL in AgentSDR

AgentSDR uses two databases. They are **not** alternatives to each other, and
they never compete for the same job:

> **PostgreSQL is the engine. Baserow is the window.**
> PostgreSQL holds everything the app needs to run. Baserow is a
> spreadsheet-style copy of the business data that people can read, filter,
> share and edit by hand.

The golden rule (docs/baserow-cloud/plan.md §1): every operation needed to run
a campaign is available in PostgreSQL. The app never needs a live Baserow
call to send an email. If Baserow is down, slow, rate-limited or
disconnected, **sending, replies, the CRM and sign-in keep working**, and the
copy catches up afterwards.

## At a glance

| | PostgreSQL | Baserow |
| --- | --- | --- |
| **What it is** | A relational database server (SQL) | A no-code database app: tables that look like a spreadsheet, on top of its own database, used through a web UI and a REST API |
| **Role in AgentSDR** | The system of record and execution engine | The customer-facing business view and editing surface |
| **Required?** | **Yes.** Nothing runs without it | **No.** An optional integration, connected per organization in Settings → Data sources → Baserow |
| **Who uses it** | The app itself (code, workers, webhooks) | People: sales team, managers, ops. Also n8n for Social Media content |
| **How the app reaches it** | Direct connection (`DATABASE_URL`, Drizzle + `postgres` driver), milliseconds per query | HTTPS REST API (`src/lib/baserow/client.ts`), about 100 ms–1 s per call, rate-limited |
| **Configured by** | Env (`DATABASE_URL`): needed before anything else can load | Per organization: URL and token saved encrypted **in PostgreSQL** |
| **What it holds** | Everything: 174 tables | A chosen subset, laid out by the blueprints (`src/lib/baserow/blueprints/`) |
| **Speed of updates** | Immediate, inside the same transaction | Eventually: the sync writes within about 15–30 s |
| **Transactions** | Yes: all-or-nothing changes across many tables | No multi-row transactions; each API call stands alone |
| **Locks and queues** | Row locks, `SKIP LOCKED`, advisory locks, unique claims | None |
| **Data rules** | 247 CHECK constraints, 71 partial unique indexes, foreign keys, 57 triggers | Field types and link fields; no cross-table rules |
| **Conditional write** ("only if unchanged") | Yes (compare-and-set in SQL) | No, so late writes are detected and repaired instead |
| **Secrets** | Encrypted credentials (AES-256-GCM) | Never; at most a masked hint |
| **Multi-tenancy** | `organization_id` on every row, checked on every query | Separate workspaces per organization |
| **Limits** | Disk size and connection count | API rate limits (about 10 concurrent requests on Cloud; AgentSDR uses 8 slots per quota group), row limits per plan |
| **Best at** | Correctness: never send twice, never email an opt-out, never mix customers | Usability: views, filters, sharing, comments, manual edits, no SQL needed |

## What lives where

| Lives in | Data |
| --- | --- |
| **PostgreSQL only** | Sign-in, sessions, organizations, members, API keys, OAuth. Send claims, queues, locks and leases. Idempotency keys and send attempts. Rate-limit state. Encrypted integration credentials. Campaign revisions. Raw email and webhook events. AI prompt versions, runs and usage. Audit log. The sync's own bookkeeping: outbox, row map, conflicts, cursors and schema registry. |
| **Both** (PostgreSQL first, then copied) | Leads (people), companies, lead lists, CRM stages, campaigns, enrollments, emails sent, replies, meetings, suppressions, daily analytics. Lead Discovery campaigns and the leads they found. |
| **Baserow only** | Things people add by hand: their own extra fields, saved views, comments and notes. AgentSDR reads a field back only when its blueprint knows it. |

## How data moves between them

```mermaid
flowchart LR
    A[App writes a row] --> P[(PostgreSQL)]
    P -- trigger, same transaction --> O[baserow_sync_outbox]
    O --> S[Sync loop<br/>rate limiter + circuit breaker]
    S -- REST API --> B[(Baserow)]
    B -- webhook / reconcile --> I[Inbound: field ownership rules]
    I --> P
```

1. **PostgreSQL first, always.** The app writes the row. A database trigger queues the change in `baserow_sync_outbox` **in the same transaction** (`scripts/add-baserow-discovery-sync.ts`), so a change can't be saved without also being queued for Baserow.
2. **The sync loop** (`src/lib/baserow/sync/`) sends queued changes to Baserow within about 15 s, in batches, through the shared rate limiter.
3. **Links** (a lead → its company, a discovered lead → its campaign) are written as AgentSDR ids and turned into Baserow row ids through `baserow_row_map`.
4. **Edits made in Baserow** come back via webhook or the periodic reconcile. They apply only to fields Baserow is allowed to change (next section).
5. **Failures never block the app.** These problems leave the row queued, retrying, `blocked` or in `dead_letter`:
   - a 429 or 5xx error;
   - a timeout;
   - a wrong token;
   - a missing field.

   Settings → Baserow → Sync health shows them, with Retry. The app's own data in PostgreSQL is unaffected.

Lead Discovery's tables (**Discovery Campaigns**, **Discovered Leads**) are
**push-only**: PostgreSQL → Baserow. **Leads** and **Companies** go both ways,
field by field (docs/baserow-cloud/lead-discovery-sync.md).

## Who decides each field

| Field | Authority |
| --- | --- |
| Lead name, title, company details, custom fields | Baserow (edits flow in; the app's edits flow out) |
| Lead email | Baserow, after validation |
| Do Not Contact, unsubscribe, suppression | **PostgreSQL** (one suppression service) |
| Current step, next send, send status, provider ids, retries | **PostgreSQL**; read-only in Baserow |
| Analytics | **PostgreSQL**; Baserow gets daily rows |
| CRM stage | Both, but every move goes through the CRM state machine |

When both sides change the same field differently, the field's owner wins.
For shared fields the later change wins, and the other value is kept in
`baserow_sync_conflicts` for a person to review.

## Why not just one of them?

**Why not run everything on Baserow?**
- It has no transactions, locks, queues or conditional writes. Without them, the guarantees the product depends on can't be built:
  - an email is never sent twice;
  - a reply stops follow-ups atomically;
  - an opt-out is always honoured;
  - two workers never take the same job.
- Every read would be a rate-limited HTTP call. Sending, webhooks and the CRM would slow down, and would stop whenever Baserow did.
- Secrets, sessions and audit data don't belong in a table that people can browse and share.

**Why not only PostgreSQL?**
- That's fine: Baserow is optional, and the app runs fully without it.
- Baserow is there for the people around the app. They get a familiar spreadsheet view with filters, sharing, comments and their own columns, without database access, SQL or giving anyone the production database.
- It also gives the customer a copy of their business data in a tool they control.

## What this means in practice

| Situation | Effect |
| --- | --- |
| PostgreSQL down | **Everything stops**: no sign-in, no sends, no webhooks. Restore it first |
| Baserow down, rate-limited or disconnected | The app works normally; the Baserow copy falls behind and catches up when it returns |
| A row edited in Baserow | Applied to PostgreSQL if Baserow owns that field; otherwise ignored or recorded as a conflict |
| A row deleted in Baserow | Never deletes anything in PostgreSQL. Depending on the table, the sync either puts the row back in Baserow or flags it for review (`receiveDelete`, `src/lib/baserow/sync/engine.server.ts`) |
| Backups | **PostgreSQL must be backed up** (with its encryption keys). Baserow can be refilled from PostgreSQL, apart from the fields people added there by hand |
| Opt-outs | Always enforced from PostgreSQL, whatever a Baserow cell says |
| Local development | The sync loop runs only with `BASEROW_SYNC_LOCAL=true` and a local `DATABASE_URL`, so a laptop never writes to the real Baserow by accident |

## Further reading

- `docs/postgresql-use-cases.md`: everything PostgreSQL does.
- `docs/baserow-cloud/plan.md`: the sync's design: ownership, conflicts, rate limits, recovery.
- `docs/baserow-cloud/lead-discovery-sync.md`: Lead Discovery's tables field by field, setup and repair.
- `docs/baserow-cloud/kuma-prompts.md`: every Baserow table and field, generated from the blueprints.

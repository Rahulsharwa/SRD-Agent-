# Baserow Cloud as AgentSDR's data home

Status: plan, 12 Dec 2026. Nothing below is built yet.

## Goal

1. Retire the local Baserow (`agentsdr-baserow` container, `http://localhost:8080`).
2. Each organization connects **one Baserow Cloud account**, the way Social
   Media already does (and n8n does): a database token, or the account's
   email and password. One connection serves Imported Leads, the CRM, outreach,
   analytics and Social Media.
3. Every piece of business data a person wants to see or edit lives in that
   Baserow: leads, companies, CRM records, campaigns, the first mail and every
   follow-up, replies, meetings, suppressions and daily analytics.
4. Importing leads: choose a file (CSV/XLSX, later Google Sheets), choose the
   Baserow table it goes into, then drag each file column (left) onto a table
   field (right), preview, and import.

## Decisions to make before building

**D1. What does PostgreSQL still do?** (recommended: A)

- **A. Postgres is the engine, Baserow is the data home.** The app keeps
  working from Postgres (sending, scheduling, "never send twice" claims,
  locks, sign-in, tenancy), and every business record is written to Baserow
  as well, within about a minute, through an outbox. Edits people make in
  Baserow to the fields we allow (lead details, stage, Do Not Contact) flow
  back through a Baserow webhook. Baserow is where the team reads, filters,
  edits and exports.
- **B. Baserow is the only store for business data.** Means rewriting the
  ~100 tables' worth of code that reads and writes them today. It loses what
  the engine relies on: transactions, unique constraints, row locks (the
  claim that stops a step being sent twice), and fast reads. Every page load
  becomes Baserow Cloud API calls (about 2 s each measured here), under
  Cloud's limit of 10 concurrent requests. Not recommended.

Postgres cannot go entirely in either case: users, sessions, organizations,
the scheduler's slot claims, job queues and the outbox itself must be in a
transactional database.

**D2. Where do API keys and tokens live?** (recommended: keep them encrypted
in Postgres; show them in Baserow without the secret)

Storing keys in a Baserow table in plain text is not safe:

- Every member of the Baserow workspace (and anyone with a token for that
  database) could read every key: Emailit, OpenRouter, Zernio, Unipile, …
- Baserow keeps old values in row history, trash, snapshots and exports, so
  a key that was replaced stays readable.
- The Baserow login itself cannot be stored in Baserow: the app needs it to
  reach Baserow at all.
- If Baserow is slow or down, every integration stops, not just the data view.

Recommended instead: a **Connections** table in Baserow that the app keeps
up to date (provider, connected or not, masked key like `sk_…4f2a`, last check
and its result, who connected it). Secrets stay where they are, encrypted with
`INTEGRATION_CREDENTIALS_KEY`. If you still want keys in Baserow, the
acceptable variant is storing only the encrypted value there, never the plain key.

**D3. Baserow Cloud plan.** Cloud limits rows **per workspace**: 3,000 on
Free, 50,000 on Premium, 250,000 on Advanced
([Baserow usage docs](https://baserow.io/user-docs/workspace-usage)). This
organization's local database already holds 859 people, 497 CRM records, 24
companies and 108 drafts. Mirroring leads, CRM, emails and replies would
pass 3,000 quickly. Plan on Premium at least, and mirror only the tables
below (not engine internals such as `crm_events`, discovery checkpoints or job
items). Cloud allows 10 concurrent API requests
([pricing FAQ](https://baserow.io/pricing)), so the sync uses batch endpoints
(up to 200 rows a call) and at most 2–3 calls at once per organization.

**D4. How the tables get created.** Creating tables and fields through the API
needs a signed-in account (email + password → JWT); a database token can only
read and write rows. Recommended: "Set up AgentSDR tables" creates a database
**AgentSDR** with every table below, when connected with email and password.
With a token, the person creates them from a downloadable template instead.

## Current state (audit, 12 Dec 2026)

- **Social Media** already uses Baserow Cloud (`api.baserow.io`, email +
  password, table 1337340, field mapping checked as writable). Its client
  `src/lib/social/baserow.ts` supports both sign-in methods, a JWT cache,
  and table/field/row calls. Its outbox (`src/lib/social/outbox.server.ts`)
  is the pattern to reuse for all sync.
- **Imported Leads CRM** uses the local Baserow through a separate connection
  (`grid_providers` key `v2-provider-baserow`, token only, table 844 "SDR",
  16 rows). Its client is `src/lib/imported-leads/baserow.ts`; settings at
  `/settings/data-sources/baserow`.
- Imported lead research and campaign audiences remember a lead by
  `tableRef` = hash(origin, table id) plus the Baserow row id
  (`src/lib/research/store.ts`, `people.raw.campaignBaserow`). Moving to a
  new table changes both, so they must be remapped (Phase 2), or syncs fail
  with "The source Baserow table changed".
- The CRM table template is missing `Campaign Outreach History` and
  `Meeting history`; table 844 is missing all three history fields.
- The import already has a mapping step, but only onto 9 fixed contact
  fields of the one CRM table, with dropdowns (no target-table choice, no
  drag and drop, no custom fields).

## Baserow tables and their fields

Every table has a primary field and an `AgentSDR ID` (the Postgres id, used
to match rows; never edited). Links are Baserow "link to table" fields.
Fields marked ✎ are editable in Baserow and flow back into AgentSDR.

| Table | Fields |
|---|---|
| **Leads** | Full Name ✎, First Name ✎, Last Name ✎, Email ✎, Email Status (verified / risky / invalid / unknown), Phone ✎, LinkedIn URL ✎, Job Title ✎, Department ✎, Seniority, Location ✎, Company → Companies, Lead Source (import / discovery / API / referral), Category ✎, Tags ✎, Do Not Contact ✎, Research Status, Research Summary, ICP Fit, ICP Reason, Lead Temperature, Buying Intent, Intent Evidence, Suggested Email Angle, Research Sources, Researched At, Created At, Updated At, plus the organization's custom lead fields |
| **Companies** | Name ✎, Domain ✎, Website ✎, Industry ✎, Size ✎, Location ✎, LinkedIn URL ✎, Company Research, Leads → Leads |
| **CRM Records** | Lead → Leads, Pipeline, Stage ✎, Category, Subcategory, Owner ✎, Next Action, Next Action At, Last Contacted At, Last Reply At, Sequence, Meeting Status, Notes ✎ |
| **Campaigns** | Name, Channel (email / LinkedIn / WhatsApp / calling), Status, Priority, Mailboxes, Steps, Enrolled, Sent, Replied, Bounced, Unsubscribed, Meetings, Created At |
| **Enrollments** | Campaign → Campaigns, Lead → Leads, Status (active / completed / replied / stopped / failed), Current Step, Next Send At, Mailbox, Stopped Reason |
| **Emails** (first mail and follow-ups) | Lead → Leads, Campaign → Campaigns, Enrollment → Enrollments, Step, Type (First mail / Follow-up / CRM reply / CRM follow-up), Subject, Body, From, To, Cc, Status (scheduled / sent / bounced / failed), Sent At, Opened, Clicked, Provider Message ID, Thread ID |
| **Replies** | Lead → Leads, Channel, From, Subject, Body, Received At, Classification (interested / not interested / out of office / referral / …), Classification Reason, Answered (yes/no), Answered At, Email → Emails (what they replied to) |
| **Follow-ups** | Lead → Leads, Sequence, Step, Channel, Status (waiting approval / approved / auto-send / sent / cancelled), Due At, Subject, Body, Sent At |
| **Meetings** | Lead → Leads, Start, End, Time Zone, Status (booked / rescheduled / cancelled / done / no-show), Join URL, Booked Via |
| **Suppressions** | Email, Reason (unsubscribed / bounced / complained / manual), Added At |
| **Daily Analytics** | Date, Channel, Campaign → Campaigns, Sent, Delivered, Opened, Clicked, Replied, Positive Replies, Bounced, Unsubscribed, Meetings Booked |
| **API Usage** (daily) | Date, Provider, Action, Requests, Errors, Cost (USD) |
| **Connections** (no secrets) | Provider, Connected, Key Hint (masked), Last Check, Last Result, Connected By, Updated At |
| **Imports** | File / Source, Target Table, Rows, Imported, Skipped, Mapping (JSON), Imported By, Imported At |
| **Social Content**, **Social Dispatches** | as today (`docs/social-media.md`) |

## How sync works (option A)

- `baserow_sync_outbox` (scoped): one pending row per (entity, id), enqueued
  in the same transaction as the change: the social outbox's design
  generalized. A burst of changes becomes one write.
- `baserow_rows` (scoped): (entity, AgentSDR id) → (Baserow table id, row
  id), so a row is created once and patched afterwards (find before create,
  as the social dispatch push does).
- A platform job `baserow-sync` every minute (production) flushes each
  organization's outbox in batches of up to 200 rows, at most 2–3 requests at
  once, backing off on failure (30 s doubling, capped at 1 h). Never loses an
  update. A "Sync now" button and route for local development.
- Edits in Baserow: a Baserow webhook (`rows.updated`, registered when
  connecting, URL carrying `org=` and a secret) posts to
  `/api/webhooks/baserow`; only ✎ fields are applied, through the same lib
  functions the app uses (e.g. Do Not Contact goes through suppression).
- Backfill: "Copy existing data to Baserow" enqueues every existing row once.
- The Baserow table never decides whether to send: the engine reads Postgres,
  so a Baserow outage delays the copy, never an email.

## Import with drag and drop

1. **Source**: upload CSV/XLSX (5 MB, as today), a Baserow table, later a
   Google Sheet.
2. **Target**: any table the connection can write (default Leads). Lists
   names from the connected account.
3. **Map**: left column = the file's columns with 2–3 sample values; right
   column = the target table's fields with their types. Drag a column onto a
   field, or choose from a menu (keyboard and screen readers). Suggested
   matches pre-filled (today's aliases: "job title" → Job Title, …).
   Unmapped columns can be skipped or, when signed in with a password, added
   as new fields. The mapping is remembered per set of headers.
4. **Preview**: per-row checks (email, LinkedIn, required fields, type
   fits the field) and duplicates against the table (email, LinkedIn,
   name + company), as `evaluate()` does today.
5. **Import**: batches of 200; an Imports row records the result; leads
   imported into Leads also land in Postgres `people` so campaigns can use them.

## Tasks

### Phase 0: Decide and prepare
1. Decide D1–D4.
2. Choose the Baserow Cloud plan; create the workspace; note its owner account.
3. Back up local Baserow (export the "SDR" database; `docker volume`
   `agentsdr-baserow-data` snapshot) before anything is removed.

### Phase 1: One Baserow connection per organization
4. Move `src/lib/social/baserow.ts` to `src/lib/baserow/client.ts` (token or
   email + password, JWT cache, add batch create / update / delete, table and
   field creation), with its tests.
5. One connection record (`grid_providers` key `baserow`), replacing both
   `social-baserow` and `v2-provider-baserow`; a one-shot migration script in
   `scripts/` copies the social connection into it.
6. Settings → Data sources → Baserow becomes the social-style form: URL
   (default `https://api.baserow.io`), token or email + password, test,
   database and table pickers with names. Social Media settings reuse it.
7. Remove `BASEROW_LOCAL_ORIGIN` and the `http://localhost:8080` default
   (`provider-config.ts`, `provider-checks.ts`, `social/baserow.ts`,
   `.env.example`); keep `BASEROW_ALLOWED_ORIGINS` for self-hosted instances.

### Phase 2: Move Imported Leads CRM to the cloud
8. Point every CRM consumer at the new client: `imported-leads/baserow.ts`,
   `import.ts`, `operations.ts`, `api/imported-leads/import/route.ts`,
   `api/imported-leads/[id]/route.ts`, `discovery/pipeline/pipeline.server.ts`,
   `scheduling/crmSync.ts`, `initial-outreach/drafts.ts` and `send.ts`,
   `outreach/intelligence/audience.ts`, `crmSync.ts`, `personalization.ts`,
   `research/store.ts` and `run.ts`, outreach `AudienceStep` / `AudiencePicker`
   / `LeadsTab`.
9. Script: copy table 844's 16 rows to the cloud Leads table and remap
   `tableRef` and row ids in `lead_research` and `people.raw.campaignBaserow`.
10. Add `Campaign Outreach History` and `Meeting history` to the template
    (or replace them with the Emails / Meetings tables, Phase 4).
11. Stop `withCrmWrite` holding a Postgres transaction during Baserow calls
    (take the lock, call Baserow, release; or a lease row).

### Phase 3: AgentSDR tables in Baserow
12. "Set up AgentSDR tables": create the database and every table and field
    above (password sign-in), idempotent (adds missing fields, never deletes).
13. Downloadable template for token-only connections; a check that lists
    missing or wrongly typed fields per table.

### Phase 4: Sync engine
14. `baserow_sync_outbox` and `baserow_rows` tables: migration script,
    Drizzle schema, `OWNED_TABLES`, tenancy registry.
15. Enqueue from every write path: people / companies, CRM records and
    stages, campaigns and enrollments, outreach emails (first mail and
    follow-ups), CRM drafts and sends, inbound replies and classifications,
    meetings, suppressions.
16. `baserow-sync` platform job (production, `PAUSE_BASEROW_SYNC`), batch
    writes, concurrency 2–3, backoff, plus Sync now.
17. Daily Analytics and API Usage roll-ups (one row per day, patched as the
    day goes on); Connections table kept current on save / test / disconnect.
18. Backfill command and button; progress shown in settings.
19. Baserow webhook for ✎ fields, registered on connect, behind its secret.

### Phase 5: Import with drag and drop
20. Import API: target table choice, field list with types, mapping onto
    any field, type checks, duplicate check against the target, batch insert,
    Imports row. Keep request parsing pure, with tests.
21. Mapping board UI (`src/components/imported-leads/LeadImport.tsx` →
    a three-step dialog), drag and drop plus menus, saved mappings.
22. Google Sheets as a source (later).

### Phase 6: Remove local Baserow
23. Stop and remove the `agentsdr-baserow` container after the backup and
    Phase 2 are confirmed; keep the volume until you say delete.
24. `docker-compose.vps.yml`: drop the `baserow` service and volume; `docker/Caddyfile`:
    drop the Baserow site; docs: `development.md`, `deploy-vps.md`,
    `deploy-netlify.md`, `social-media.md`, `CLAUDE.md`.
25. E2E: connect, set up tables, import 20 leads by drag and drop, run a
    campaign (first mail + follow-up), receive a reply, see each in Baserow
    within a minute; edit a lead in Baserow and see it in AgentSDR; a second
    organization sees none of it.

## Risks

- Row limits per workspace: watch usage; the sync stops with a clear
  message, never silently, when Baserow refuses a write.
- API limits: 10 concurrent requests on Cloud; batching keeps a busy day
  well inside it.
- Personal data (names, emails, message bodies) is copied to Baserow Cloud:
  confirm this is acceptable for your customers and update the privacy notice.
- A person deleting a row or field in Baserow: the sync recreates rows and
  reports missing fields; it never deletes AgentSDR data.

# Baserow Cloud as AgentSDR's data home

Status: plan, revised 12 Dec 2026. Nothing below is built yet.
Kuma prompts for each workspace: [kuma-prompts.md](kuma-prompts.md).

## Goal

AgentSDR replaces the n8n SDR automation (Baserow → AI agent → loop → send
mail one by one → update Baserow → follow-ups → replies) with a real product:
a CRM, campaign views and analytics, with **Baserow Cloud holding the data**.

- The local Baserow (`agentsdr-baserow`, `localhost:8080`) is retired.
- Each customer (organization) connects its own Baserow Cloud account,
  email + password or tokens, as Social Media does today.
- Data is split across purpose-built **workspaces**, each created from a
  Kuma prompt the app gives you, then checked by the app.
- Leads are imported from CSV/XLSX (later Google Sheets) into a table you
  choose, by dragging file columns onto table fields.

## Decisions taken (12 Dec 2026)

- API keys, tokens and Baserow logins are stored in Baserow, in a separate
  **Access & Keys** workspace that only admins can open. Team members get
  access to Leads / Campaigns workspaces only.
- One workspace per purpose; more can be added later from the same pattern.
- Baserow plan will be upgraded as data grows.

## Architecture

### Workspaces

| Workspace | Database | Tables | Who opens it |
|---|---|---|---|
| **AgentSDR Access & Keys** | Access | API Keys, Baserow Accounts, Team Access, Workspace Registry, Audit Log | Admins only |
| **AgentSDR Leads & CRM** | Leads CRM | Leads, Companies, Lead Lists, CRM Pipeline, Notes & Tasks, Suppressions | Sales team |
| **AgentSDR Campaigns & Analytics** | Campaigns | Campaigns, Sequence Steps, Enrollments, Emails, Replies, Meetings, Comments, Daily Analytics, API Usage | Sales team, managers |
| **Social Media** (exists) | as today | Content, Dispatches | Marketing |
| *future* (WhatsApp & Calling, LinkedIn, a client's own, …) | from a new blueprint | | |

Rules that follow from Baserow itself:

- **Link fields only work inside one database.** Leads (Leads & CRM) and
  Emails (Campaigns) live in different workspaces, so the Campaigns tables
  carry `Lead ID` plus a readable copy of `Lead Name` / `Lead Email` /
  `Company`, not a Baserow link. Inside a database, real link fields are used.
- **A database token belongs to one workspace.** The app therefore connects
  with one Baserow login (the *AgentSDR service* account, member of every
  AgentSDR workspace), or with one token per workspace.

### The app's side: blueprints, registry, structure check

- **Blueprint** (`src/lib/baserow/blueprints/<workspace>.ts`): the exact
  tables, field names, types and select options the app reads and writes,
  with a version. The Kuma prompt is generated from it, so prompt and app
  never disagree. A future workspace = a new blueprint file.
- **Workspace registry**: after connecting, Settings → Baserow lists the
  account's workspaces; the admin assigns each purpose (Keys, Leads & CRM,
  Campaigns, Social) to a workspace and database. Stored in the Workspace
  Registry table and cached by the app.
- **Structure check**: compares each workspace with its blueprint and lists
  what is missing or has the wrong type ("Leads: missing Lead Status (single
  select)"). **Fix automatically** adds missing fields and options through
  the API (needs the password login); it never deletes or renames anything.
  After the first check the app remembers **field ids**, so renaming a field
  in Baserow later does not break the sync.
- **Copy Kuma prompt** button per workspace, from the blueprint.

### What is stored where

Baserow is the record for every business row: leads, companies, CRM stages,
campaigns, every email (first mail, follow-ups, replies we sent), replies we
received, meetings, comments, analytics, keys, team access.

PostgreSQL stays underneath as the engine's working memory, run by us and
invisible to customers. It holds only what a sending engine must have and
Baserow cannot provide (see Scenarios 1–4):

- sign-in: users, sessions, organizations, members (Better Auth; passwords
  hashed, never readable);
- the one secret needed to reach Baserow at all (the service login or
  tokens), encrypted;
- the send queue and "this step was sent" claims, so no email is ever sent
  twice, even if two servers run or Baserow times out mid-send;
- the scheduler's slots, job queues, locks, webhook de-duplication;
- the Baserow outbox (changes waiting to be written) and a row-id map;
- a short-lived cache of Baserow data for fast pages.

If Baserow is down, sending continues from the queue and Baserow catches up;
nothing customer-facing lives only in Postgres.

### The n8n flow, mapped

| n8n node | AgentSDR |
|---|---|
| Baserow: Get many (filter "Status = New") | Campaign audience = a Baserow view or filter on Leads (same row filter as Social Media) |
| AI Agent (write the email from lead context) | Research + email writer (Langfuse prompts, campaign instructions), optional approval |
| Split in batches / Loop / Wait | Scheduler: per-mailbox gap, sending hours, daily limit, one email at a time |
| Gmail / Emailit: Send | Mailbox send (Gmail or Emailit) |
| Baserow: Update row | Emails row written, Lead Status / Last Contacted At updated |
| Wait N days → follow-up | Sequence steps with wait days |
| Gmail trigger on reply | Reply ingestion + AI classification → Replies row, sequence stops, CRM stage moves |

## Execution

### Phase 0: Set up (you)
1. Create the three workspaces; paste each Kuma prompt
   ([kuma-prompts.md](kuma-prompts.md)); review what Kuma built.
2. Create the *AgentSDR service* Baserow account; invite it to every
   AgentSDR workspace (Builder role). Keep 2FA off on that account, or use
   tokens instead (Scenario 8).
3. Back up the local Baserow (export database "SDR"; keep the Docker volume).

### Phase 1: Connection, blueprints, structure check
4. One Baserow client (`src/lib/baserow/client.ts`, from
   `src/lib/social/baserow.ts`): password or token, JWT cache, batch create /
   update / delete, field and table creation, 429 back-off, at most 3 calls
   at once per account.
5. One connection per organization replacing `social-baserow` and
   `v2-provider-baserow` (one-shot migration script copies the social one).
6. Blueprints for Access & Keys, Leads & CRM, Campaigns & Analytics; Kuma
   prompt generator; structure check; Fix automatically; field-id memory.
7. Settings → Baserow: sign in, assign workspaces, run the check, copy
   prompts. Remove `BASEROW_LOCAL_ORIGIN` / the localhost default.

### Phase 2: Access & Keys workspace
8. Integrations read their keys from the API Keys table (by Provider and
   Organization ID), cached 60 s per organization, the way platform
   credentials are cached today; saving a key in AgentSDR writes the row.
   Covers Emailit, OpenRouter, Unipile, Zernio, Apify, SignalHire,
   EmailVerify, Langfuse, Cal.com, R2, GoLogin.
9. Connection checks write Last Checked At / Last Check Result; every
   change writes an Audit Log row.
10. One-shot script copies today's encrypted keys into the table (after you
    confirm), then the old rows are removed.

### Phase 3: Leads & CRM on the cloud
11. Move every Imported Leads consumer to the new client and the Leads
    table: `imported-leads/*`, `api/imported-leads/*`,
    `discovery/pipeline/pipeline.server.ts`, `scheduling/crmSync.ts`,
    `initial-outreach/*`, `outreach/intelligence/{audience,crmSync,personalization}.ts`,
    `research/*`, outreach `AudienceStep` / `AudiencePicker` / `LeadsTab`.
12. Script: copy table 844's 16 leads to the cloud Leads table; remap
    `tableRef` and row ids in `lead_research` and `people.raw.campaignBaserow`.
13. Lead Discovery writes found leads straight into Leads.
14. CRM board reads and writes CRM Pipeline; stage changes in Baserow come
    back through a Baserow webhook.

### Phase 4: Import with drag and drop
15. Source: CSV/XLSX upload (later Google Sheets, another Baserow table).
16. Target: any table in Leads & CRM (default Leads), names from the account.
17. Mapping board: file columns with sample values on the left, the table's
    fields with types on the right; drag to map, or pick from a menu
    (keyboard); suggestions pre-filled; unmapped columns skipped or added as
    new fields; mapping remembered per header set.
18. Preview: invalid rows and duplicates (email, LinkedIn, name + company)
    against the target; import in background batches of 200 with progress;
    a Lead Lists row records the result.

### Phase 5: Campaigns & Analytics workspace
19. Campaigns and Sequence Steps written when created or edited in AgentSDR.
20. Every enrollment, scheduled email, sent email (first mail and each
    follow-up), bounce, reply, classification, meeting and comment written
    to its table within a minute (outbox, batched).
21. Daily Analytics and API Usage: one row per day per campaign / provider,
    updated through the day.
22. Edits that flow back from Baserow (webhook, only allowed fields): Lead
    Status = Do not contact, Enrollment Status = Paused, Comments.
23. Backfill: existing campaigns, 25 sent emails, drafts, analytics.

### Phase 6: Retire the local Baserow and old copies
24. Remove the `agentsdr-baserow` container (keep its volume until you say
    delete), the VPS compose `baserow` service and Caddy site, and old docs.
25. Drop Postgres tables whose data now lives only in Baserow, one area at
    a time, after its pages read from Baserow (leads custom fields, CRM notes,
    analytics roll-ups, social settings, …).

### Phase 7: Managed service
26. Onboarding wizard for a new customer: connect Baserow → create
    workspaces (Kuma prompt or Fix automatically) → check → import leads →
    connect mailbox → first campaign.
27. Health page per customer: structure status, sync backlog, last error,
    rows used against the plan limit.
28. End-to-end test on a disposable Baserow workspace: import 20 leads by
    drag and drop, run a campaign (first mail + follow-up), get a reply, see
    each row appear; a second organization sees none of it.

## Scenarios to plan for

1. **Baserow Cloud is slow or down.** Pages show cached data with a notice;
   sending continues from the queue; writes wait in the outbox and catch up.
   Without Postgres underneath, every campaign would stop.
2. **Rate limit** (Cloud: 10 concurrent requests). A busy day of sends,
   replies and imports is batched (200 rows a call) and throttled; a 429
   backs off instead of failing.
3. **A send times out half-way.** Did the email go? The send claim in
   Postgres answers that; it is why "never send twice" cannot live in Baserow,
   which has no transactions or locks.
4. **Two servers / restarts.** Scaling the app to several servers needs one
   shared queue and locks (Postgres); Baserow cannot hand out a job to
   exactly one worker.
5. **Row limit reached.** Baserow refuses writes; the sync pauses with
   "Baserow plan limit reached in Campaigns & Analytics", nothing is lost,
   it resumes after the upgrade. Emails and analytics grow fastest: about
   (leads × steps) rows per campaign.
6. **Someone renames, deletes or retypes a field or table.** Renames are
   harmless (field ids). Deletes and type changes fail the structure check;
   that table's sync pauses until Fix automatically or a person restores it.
7. **Kuma builds something slightly different** (a name, a type, a missing
   option). The structure check lists it; Fix automatically completes it.
8. **The service account's password changes, or 2FA is switched on.**
   Password sign-in stops working; the app shows "Baserow sign-in failed"
   and stops syncing until it is updated. Database tokens per workspace avoid
   2FA conflicts.
9. **A key leaks, or the Access workspace is shared by mistake.** Rotate in
   the provider and in the API Keys row; Baserow's row history still holds the
   old value, so treat any key that was in a leaked workspace as exposed.
   The Audit Log shows who changed what.
10. **A team member edits a lead mid-campaign** (new email, Do not contact).
    The webhook applies it: a new email address is used from the next step;
    Do not contact stops all outreach at once.
11. **Duplicates** across imports and Lead Discovery: matched on email,
    LinkedIn URL, or name + company before insert.
12. **Big imports** (10,000+ rows): background job with progress; you can
    leave the page.
13. **Many customers (managed service).** Each customer's data sits in that
    customer's own Baserow account and workspaces, so their limits and data
    are separate. If you host customers in your own Baserow account instead,
    one workspace set per customer, and your plan's limits are shared.
14. **A customer leaves or asks for deletion.** Delete their workspaces and
    their organization's engine rows; the registry lists everything to remove.
15. **Blueprint changes in a later AgentSDR version.** The blueprint version
    goes up; the structure check offers the new fields; old data is untouched.
16. **Moving to self-hosted Baserow later** (no row or API limits): change
    the URL and allow it in `BASEROW_ALLOWED_ORIGINS`; nothing else changes.
17. **Personal data abroad.** Lead names, emails and message bodies are
    stored in Baserow Cloud; check where Baserow hosts it and say so in your
    customer terms.

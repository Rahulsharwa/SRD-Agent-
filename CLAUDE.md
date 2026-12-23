# AgentSDR_v2

## TypeScript, not JavaScript

Write all new code in TypeScript (`.ts` / `.tsx`). Do not add new `.js` or `.mjs`
files, including one-off tooling — a throwaway script tends not to stay
throwaway, and untyped code that touches the database is where schema drift
hides.

This applies to `scripts/` too. The existing files there are plain `.js` for
historical reasons; new migrations should be `.ts`, run with `bun run`.

`npx tsc --noEmit` must pass before anything is committed.

## `scripts/` is database migration history

`scripts/*.js` are **not** application logic and nothing in `src/` imports them.
They are one-shot migrations, run by hand (`node scripts/<name>.js`) against the
live Postgres, each loading `.env.local` and connecting via `DATABASE_URL`.

They matter more than their "scratch script" appearance suggests: `drizzle.config.ts`
declares `out: "./drizzle"`, but **no `drizzle/` directory exists** — no generated
migrations have ever been committed. So these files are the only written record of
how the schema was built, and the only reproducible path to a fresh database.

Do not delete them as dead code. Conventions:

- Guard DDL with `IF NOT EXISTS` / `IF EXISTS` so re-running is safe.
- Seed scripts should UPSERT, not blind-INSERT.
- Adding a column means updating both the migration and the matching Drizzle
  schema in `src/lib/**/schema.ts` — they are kept in sync by hand.

Longer term this should move to real Drizzle migrations; until then, treat
`scripts/` as the source of truth for schema history.

## New schema changes: `db/migrations/`, expand then contract

From December 2026 a schema change is a SQL file
`db/migrations/<YYYYMMDDHHMM>-<name>.sql` (the unprefixed files there are
history, applied by their `scripts/add-*.ts`). `bun run db:migrate`
(`scripts/db/migrate.ts`) applies the ones the database has not recorded in
`schema_migrations`, each in a transaction, under an advisory lock; the
Docker entrypoint runs it before the app starts, and readiness
(`/api/health/ready`) stays 503 until every migration the build ships is
applied. Rules (`src/lib/schemaMigrations/rules.ts`, checked by
`bun run db:migrate:lint` in CI):

- **Expand only.** A release may add tables, nullable or defaulted columns,
  indexes and constraints existing rows satisfy, so the previous image keeps
  working on the new schema and a rollback is just the previous image. A
  drop, rename, type change or SET NOT NULL waits for a later release, once
  no running image uses the old shape, and carries a
  `-- contract: <why it is safe now>` line.
- **Re-runnable.** Guard with IF NOT EXISTS: a fresh install applies
  `db/schema.sql` and then every migration again.
- **Append-only.** Never edit an applied migration; the runner refuses a
  changed checksum. Add a new one.
- `CREATE INDEX CONCURRENTLY` goes in its own file starting with
  `-- migrate:no-transaction`.
- Afterwards update the Drizzle schema and regenerate the snapshot with
  `bun run db:schema:dump` (the snapshot went stale once; a fresh install
  lacked 32 tables).

## Schema layout

Drizzle table definitions live in domain-scoped files, not one central schema:

- `src/lib/schema.ts` — the entry point `drizzle.config.ts` points at
- `src/lib/outreach/schema.ts` — campaigns, leads, mailboxes, emails
- `src/lib/crm/schema.ts` — CRM workflow, conversations, sequences, and knowledge
- `src/lib/inbox/schema.ts` — Master Inbox and inbound-delivery diagnostics
- `src/lib/scheduler/schema.ts` — the in-process scheduler's slot claims
  (`scheduled_job_runs`, platform-wide; see `src/lib/scheduler/`)
- `src/lib/publicApi/schema.ts` - API keys for the public API (`api_keys`)
- `src/lib/social/schema.ts` — Social Media approval, publishing and analytics
  (`social_*`; design in `docs/social-media.md`)
- `src/lib/auth/schema.ts` — Better Auth: users, sessions, accounts,
  verifications, organizations, members, invitations, teams, team_members
- `src/lib/retired/` — tables of removed features (LinkedIn, WhatsApp,
  calling, modules); see "Retired: calling, LinkedIn and WhatsApp" below

## Multi-tenancy: everything belongs to an organization

AgentSDR is multi-tenant. People sign in with Better Auth (email + password,
verified; Google when `GOOGLE_CLIENT_ID/SECRET` are set; auth mail through
Resend) and work inside an **organization** (roles owner / admin / member;
teams group people but do not scope data). Every piece of business data
belongs to exactly one organization. Read `docs/multi-tenancy/conventions.md`
before touching any query — it is the rulebook; `plan.md` beside it is the
history of the migration.

The non-negotiables:

- **Every entry point opens the organization scope once.** Routes:
  `withOrgContext(request, fn)` (or `requireCrmMutationContext` +
  `runInOrganization`). Server pages: `requirePageOrgContext()`. Workers,
  cron routes, webhooks and token links resolve the organization *from the
  data* (mailbox, Emailit sender, grid table, job row) and
  run each item in `runInOrganization(item.organizationId, …)`.
- **Every query on a scoped table filters by organization**: `inOrg(table)`
  in Drizzle, `organization_id = ${currentOrganizationId()}` in raw SQL,
  inherited tables through their scoped parent. Inserts set
  `organizationId` (TypeScript enforces it; the database has no default).
  Fetch-by-id of another organization's row is a 404.
- **It fails closed.** `currentOrganizationId()` outside a scope throws —
  never "default" to some organization.
- **A new table must be classified** in `src/lib/tenancy/registry.ts`
  (scoped / inherited / global) and, if scoped, created with
  `organization_id uuid NOT NULL REFERENCES organizations(id)`.
  `bun run scripts/check-organization-scope.ts --contract` fails on any
  unclassified table, missing column, invalid key or index.
- **Uniques are per organization** (email, domain, pipeline name, integration
  key, …) except provider identities (Gmail mailbox, provider message ids,
  and the retired Unipile/LinkedIn ids), which stay global because inbound webhooks
  find their organization through them.
- **Prove isolation after changing data access**: start a server on a
  disposable local copy and run `BASE_URL=… bun run --conditions=react-server
  scripts/e2e/tenancy-isolation.ts` — a second organization must see,
  change and count nothing of the first (it refuses to run against a
  non-local DATABASE_URL).

Settings that used to mean "the workspace" — platform integrations,
OpenRouter BYOK, AI and enrichment connections, the default CRM pipeline
(`ensureCrmDefaults()`), sequences, knowledge, lead categories, custom lead
fields — are per organization, created lazily on first use. Members can use
the product; owners and admins also manage integrations, AI settings,
members and teams (`requirePermission`, `src/lib/auth/permissions.ts`).
Platform-wide monitoring (Settings → Monitoring) is shown only to the
**platform operator** — an owner or admin of the initial organization
(`metadata.initial`; `isPlatformOperator`).

## Outreach merge fields

Lead columns beyond Email / First Name / Last Name / Name / Company are not
dropped on import. `src/lib/outreach/leadImport.ts` camelCases each unrecognized
CSV/XLSX header (`"Job Title"` → `jobTitle`) into the lead's `customFields` JSON,
and `src/lib/outreach/scheduler.ts` resolves any leftover `{{key}}` against it
case-insensitively. Unmatched tokens resolve to `""`, the same as a missing
first name.

## Platform integrations, not env

Google Workspace (Gmail service account), Cal.com (booking links and the
booking webhook) and Langfuse (prompts and tracing) are connected
**per organization** (`PlatformKey`: Settings → Email connection for Google
and Cal.com; Langfuse on Settings → AI provider), never from env — there is no env fallback. `src/lib/platform/` owns them: `catalog.ts` (client-safe fields),
`credentials.ts` (`getPlatformCredentials` / `requirePlatformCredentials` /
`isPlatformConnected`), `verify.ts` (one live call before saving).

Each is one row per organization in `grid_providers` keyed `platform-<key>`
(unique per organization), its credentials encrypted in
`grid_provider_credentials` like every other integration. Reads are cached
30 s per process, keyed by (organization, platform), so a change reaches
other instances within that window. The Cal.com webhook URL carries `org=`.

A feature works only while its integration is connected: background jobs
return early, user-facing routes answer 409 (`PlatformNotConnectedError`),
and pages wrap in `RequiresPlatform`, which shows a Connect prompt. New code
that calls one of these services must do the same — never read its keys
from `process.env`.

Env keeps only what is needed before the database can be read or decrypted
(`DATABASE_URL`, `BETTER_AUTH_*`, `INTEGRATION_CREDENTIALS_KEY`), platform
infrastructure shared by every organization (`RESEND_API_KEY`,
`AUTH_EMAIL_FROM`, `GOOGLE_CLIENT_ID/SECRET` for sign-in), public URLs,
cron secrets and tuning knobs. One deliberate exception:

- The table HTTP column's `authEnvVar` calls an API the user names, and
  reads the secret from an env var the user names. The name must start with
  `GRID_HTTP_SECRET_` (checked when the column is saved and again when it
  runs), so a member cannot point it at `DATABASE_URL` or
  `INTEGRATION_CREDENTIALS_KEY`. The call itself refuses loopback, private,
  link-local and CGNAT addresses (resolved, redirects re-checked) unless
  `GRID_HTTP_ALLOW_PRIVATE=true`; see `src/lib/grid/runners/http.ts`.

`scripts/migrate-env-to-integrations.ts` copied an existing env setup into
the store once (verifying each; Langfuse's old `LANGFUSE_*` keys too); keep
it as the record of that move (Unipile and R2 went through it too, before
they were retired).

## Lead Discovery reaches Baserow through the sync, by trigger

Everything Lead Discovery finds lands in Baserow's **AgentSDR Leads & CRM**
workspace (blueprint `leads_crm` v2): **Discovery Campaigns** and
**Discovered Leads** (push-only, linked to each other and to **Leads**),
plus the research and email-status fields of **Leads**. Database triggers
(`scripts/add-baserow-discovery-sync.ts`) queue each change in
`baserow_sync_outbox` in the same transaction. The sync loop
(`src/lib/baserow/sync/`) writes it within ~15 s. A new table or field is a
blueprint entry, an adapter (`adapters.server.ts`, listed in `coverage.ts`)
and, for a new source table, an enqueue trigger.

The loop runs in production. Locally it runs only with `BASEROW_SYNC_LOCAL=true`
and a local `DATABASE_URL`. Full map: `docs/baserow-cloud/lead-discovery-sync.md`.

## The public API: API keys, not sessions

`/api/v1/*` is for other applications, not the UI (`docs/api.mdx`). It is
public in `proxy.ts`, so every route there starts with `withApiKey()`
(`src/lib/publicApi/http.ts`), which finds the organization from the key and
runs the handler in `runInOrganization`; never add one that doesn't. Keys
are `api_keys` rows (Settings, API keys; the integrations permission),
stored as a SHA-256 hash and shown once. A route reuses the app's own lib
functions rather than its own copy of the rules: leads go through
`importRowsForCampaign` (the sheet import's duplicate and suppression
checks), a stop through `stopCampaignLeads` (`sequence_completed`, not
suppression). Keep request parsing pure in `requests.ts`, with tests.

## The MCP server: AI assistants work the app

`/api/mcp` (public in `proxy.ts`) is an MCP server (Streamable HTTP,
stateless, `@modelcontextprotocol/server` v2) so Claude, Claude Code or any
MCP client can do a rep's work; `docs/mcp.mdx` is the user guide, Settings →
AI assistants the connect page. Two ways in, both resolving ONE organization
(`src/lib/mcp/caller.ts`):

- **OAuth** — this app is the authorization server (`@better-auth/mcp` +
  `cimd` + `jwt` in `src/lib/auth/server.ts`; tables `jwks`, `oauth_*`,
  `scripts/create-oauth-provider-tables.ts`). The organization is chosen at
  sign-in (`/oauth/organization`), stored as the consent's `referenceId` and
  carried in the token's `organization_id` claim. Every request re-checks the
  membership AND that the consent still exists, so Disconnect is immediate.
  Discovery lives at root `/.well-known/*` routes because Better Auth is
  mounted under `/api/auth`.
- **API key** (`Bearer asdr_…`) for headless clients; acts as the organization.

Both carry **scopes** (`src/lib/publicApi/scopes.ts`, one registry for MCP
and `/api/v1`): `crm:read` / `crm:write` / `crm:send` (+ `campaigns:*` for
the REST API). The person can withhold scopes on the consent screen; API keys
store theirs in `api_keys.scopes` (NULL = all, for old keys). Each tool names
its scope (`CRM_TOOL_SCOPES`); the per-request server lists only the tools
the caller may use and `run()` re-checks.

Tools live in `src/lib/mcp/tools/<area>.ts`, named `<area>_<verb>`, and call
the same lib functions the app's routes call inside `runInOrganization`,
never their own copy of the rules. Each returns compact JSON (ids needed for
the next call beside what they act on; long text cut with a stated limit)
and turns failures into `isError` results the model can act on. Actions are
attributed via `actorRef` = "<name> via AI assistant". Sending must stay its
own scope and tool, annotated destructive/open-world.

The JWT signing key in `jwks` is encrypted with `BETTER_AUTH_SECRET`. The
local dev server has its own secret but the production database, so OAuth
tested locally leaves a key production cannot read: delete the `jwks` and
`oauth_*` rows a local test created before production issues tokens.

## Prompts live in Langfuse, and every AI call is traced

Langfuse is an optional platform integration **per organization**
(`langfuse`: host, public and secret key; Settings → AI provider, under
OpenRouter). An organization that connects its project gets its prompts from
there and its traces sent there; one that has not — or code running outside
an organization scope — uses the copies in code and traces nothing. Our own
is self-hosted `fuse.kandid.ai`, server v3, so the `@langfuse/*` SDK is
pinned to v5 (v6 needs a v4 server). There are no `LANGFUSE_*` keys in env.

Every prompt AgentSDR writes itself is a Langfuse prompt.
`src/lib/prompts/registry.ts` lists them by name (`<area>/<what>`, e.g.
`crm/draft-system`, `outreach/v2-task`) with the copy in code, which is
what saving the integration uploads to the project (only the missing ones,
labelled production; `src/lib/observability/langfusePrompts.ts`), what
`scripts/seed-langfuse-prompts.ts --org <id>` syncs (`--update` pushes a
changed copy as a new production version, `--check` lists differences) and
what a call uses when Langfuse is unconnected or unreachable (tests always).
Templates use `{{variable}}` plus `{{#flag}}…{{/flag}}` / `{{^flag}}…{{/flag}}`
sections (`src/lib/prompts/template.ts`), so wording stays in Langfuse and
code only computes values. What organizations write (CRM
instructions, knowledge, campaign instructions) stays in the database and
reaches a prompt as a variable. Never write prompt text inline in a feature:
add it to the registry and read it with `getPrompt` / `getPromptTemplate`
(`src/lib/observability/langfuse.ts`: one client per organization, 60 s
cache). Anything that caches a result built from a prompt must key it by
organization.

Every model call is wrapped in `traceGeneration` (input, prompt versions,
model, output, tokens, errors; tagged with the organization as
`userId: org:<id>`). OpenRouter's structured calls trace at
`completeStructuredWithOpenRouter`. One OpenTelemetry provider serves the process; its processor
(`src/lib/observability/langfuseRouting.ts`) routes each span to its
organization's own `LangfuseSpanProcessor` by the `agentsdr.organization_id`
it carries, and drops spans of organizations without Langfuse. Env keeps only
`LANGFUSE_TRACING=off` (stops traces for every organization — they hold lead
names and message text — and keeps prompts) and `LANGFUSE_TRACING_ENVIRONMENT`.
Tests and the public demo never reach Langfuse. Tracing must never break a
call: failures are logged and swallowed.

## Campaign priority: which campaign an account works first

Email campaigns have a `priority` (urgent / high /
medium / low, default medium; `scripts/add-campaign-priority.ts`), defined
once in `src/lib/campaigns/priority.ts`. A sending account takes its next
lead from the highest-priority campaign that has one due and reaches a lower
one only when every higher one has nothing due; within a priority the
engine keeps its old order. Priority outranks follow-ups-first (an Urgent
first message beats a Low follow-up). SQL orders through `campaignPriorityRankSql` (never the text:
alphabetically "high" < "low"); the email queue plans through
`planMailboxQueues`. Email's queue is built once a morning, so an Urgent or
High campaign that gets leads, starts or is raised rebuilds the
organization's queue a minute later (`src/lib/outreach/queueRefresh.ts`;
production only, never a second daily allowance). The standing "Referral"
email campaign (`scripts/create-referral-campaigns.ts`) is Urgent.
`scripts/e2e/campaign-priority.ts` and `campaign-priority-api.ts` prove it on
a disposable database.

## Sending rules, not constants

Operational numbers — emails a day, send gaps, sending hours, the CRM
follow-up gap, the default phone country — are per-organization **Sending rules**, declared once in
`src/lib/channels/rules.ts` (client-safe: default, hard min/max, a `safe`
edge past which the page warns). Stored in `channel_settings` (one row per
organization and channel, only the keys that differ from the default), read
through `channelRules(channel)` in `rules.server.ts` (cached 30 s). Resolution
is account override → organization rule → default; the override is the
mailbox's own `daily_send_limit`. Channels are `email` and `general`. The settings form is generated from
the registry, so a new limit is a registry entry plus the engine reading it —
never a new constant or env var.

## CRM follow-ups: chase each lead until they move up a stage or say stop

A reply's AI classification always applies (`replyClassificationDecision`,
`src/lib/crm/stateMachine.ts`; call transcripts keep the stricter
`classificationApplicationDecision`), and its stage's sequence drafts the
immediate reply. The rep may change the stage, then sends the reply from the
CRM — AI draft or their own. That send (or confirming the stage after it)
starts the stage's follow-ups; a reply typed outside AgentSDR does not.

A sequence with **Send follow-ups automatically** (`crm_sequences.
auto_send_follow_ups`, off by default) hands its follow-up drafts to
`src/lib/crm/autoFollowUps.ts` (`crm_drafts.auto_send_at`) instead of Action
required. The platform job `crm-auto-follow-ups` (every 5 min, production
only, `PAUSE_CRM_AUTOSEND`) sends at most one per sending account per run,
oldest first, through `sendDraft` with actor `system`, and only inside the
account's hours and its `crmFollowUpGapMinutes` Sending rule (default 30).
Email follow-ups share the mailbox's gap and daily limit with campaigns, and
the campaign scheduler yields a mailbox's turn to a waiting follow-up. A draft
the sender cannot send within 48 h, or that a person takes over ("Review
before sending"), goes to Action required like any other.

The immediate reply is a person's unless its sequence has **Send the
immediate reply automatically** (`crm_sequences.auto_send_reply`, off by
default): then a reply draft that answers the latest inbound on an *applied*
classification gets `auto_send_at` = drafted + `AUTO_REPLY_HOLD_MS` (15 min,
`autoFollowUpRules.ts`) and the same sender takes it; a classification held
for review keeps it on a person's desk.

**Never idle.** `crm_sequences.then_sequence_id` names what follows when a
run's steps run out (or a stage has no follow-ups): the record continues with
that sequence from its first follow-up instead of going idle
(`continueWithThenSequenceInTransaction`, `sequences.ts`; in a savepoint, so
a failure costs only the chaining). It may name itself — the **Long-term
loop**, one useful touch every 21 days until they reply or say stop. Not for
Do Not Contact, closed or paused records.

**Meetings** (`src/lib/crm/meetings.ts`, table `crm_meetings`). A draft may
carry `{{booking_link}}`; `sendDraft` replaces it with the record's own
Cal.com link (`crm_settings.booking_url` + a 5-character
`crm_records.booking_code` in `metadata[c]`, longer than AI-campaign codes so
they never collide) and counts the send (`booking_link_sent_count`). A plain link to the same
Cal.com user or team pasted instead gets the code too (`codePlainBookingLinks`,
`bookingLinkToken.ts`); an already-coded link is left alone. The Cal.com
webhook (`/api/webhooks/calcom`, after the AI-campaign handling) matches a
booking to a record by that code, the booking's uid, an AI-campaign code's
person, or the attendee's email; it books or moves the open meeting and
moves the stage to `meeting_booked` (reply drafted); a cancellation goes back
to `meeting_requested`. A step with `timing = 'before_meeting'` is due that
long before the open meeting starts (`stepTiming.ts`; skipped with no meeting
or when its time has passed; re-timed by `rescheduleMeetingStepsInTransaction`).
Once a meeting's end passes with no outcome, the record is in Action required
as "Did they show up?" (`meeting_outcome` group); the answer moves it to
`meeting_done` or `meeting_no_show`. Stage keys are looked up by key; an
organization that removed one just keeps the meeting row.

**The template** (`src/lib/crm/followUpTemplate.ts`): a new organization's
pipeline is seeded with the ladder Interested → Meeting Booked → Meeting Done
→ Pilot → Customer (+ No-show) and a sequence per stage chained into the
Long-term loop. `scripts/apply-crm-follow-up-template.ts` (dry run unless
`--apply`; `--loop-existing` chains existing interested-stage sequences)
brings an existing organization up to it without replacing its assignments.

**A hand-off to a new point of contact** (email only,
`src/lib/crm/draftRecipients.ts`). When the thread hands us to someone else
(introduced, copied in, or an address given), the draft writer names them in
`addressTo`; the draft is then To the new contact with the Person in Cc
(`crm_drafts.to_email` / `cc_emails`, `scripts/add-crm-draft-recipients.ts`),
and `sendDraft` sends with them. An address is believed only if it appears
in the conversation the writer was shown. Follow-ups keep going where our
last message went. The record stays the Person's; the new contact's replies
on the thread attach to it (`replyBridge.ts`). Both draft editors show To/Cc.

**Referrals** (`src/lib/crm/referrals.ts`, `crm_referrals`): people a
reply points us to, read out after classification and shown in Action
required ("Referral to review") and on the record. Approving one enrolls the
person in the chosen email campaign (the standing Urgent "Referral"
campaign, `scripts/create-referral-campaigns.ts`); from there the campaign
sends every step on its own. For email the box offers, when possible: the
mailbox that emailed the referrer (a pinned pending `outreach_leads.mailbox_id`),
replying on the referrer's own Gmail thread (`outreach_leads.reply_thread`:
every step keeps its subject and thread, strictly that mailbox) and copying
the referrer on every step in Cc or Bcc (`cc_emails` / `bcc_emails`); never
the thread or a copy for an anonymous referral. Approving also ends the
referrer's "ask for the contact" follow-ups. A provider thread holds one CRM
conversation per PERSON (`crm_conversations_provider_thread_person_uq`), so
the referred person's replies on the referrer's thread land on their own
record (`replyBridge.ts` senderOwnsThread), with the campaign's emails beside
them, and stop their outreach; a colleague merely copied in still joins the
lead's conversation. `scripts/e2e/referral-campaign-thread.ts`
proves it.

An **out-of-office** reply needs no answer and never reaches Action required
(`src/lib/crm/outOfOffice.ts`). Ingest still stops the person's outreach on
arrival, but first writes down what it stopped (`outreach.paused_by_reply`
event: email campaign enrollments, the record's next CRM
follow-up). When the classifier reads the reply as `out_of_office`, that is
put back: the next message goes out when it was due, or on the return day
the classifier read from the notice (`suggestedNextActionAt`, start of that
day in the organization's time zone) if later. No draft is written. An
out-of-office keeps any stage the record already has. If an earlier reply from the person is still unanswered, the
normal reply flow runs instead.

Every draft (`buildDraftPrompt`, `src/lib/crm/ai/draft.ts`) is told who it
goes out as (`sender`: the sending mailbox's display name,
`src/lib/crm/draftSender.ts`), `now` in the organization's
time zone, and `sequenceProgress` (step of total, our messages since the
person last wrote). Knowledge reaches it whole: there is no default budget,
because a 2,000-token cap cut the case study and dropped the documents after
it. The system prompt's general rules (write as the sender, no claims of work
not shown in the thread, no promises to send later, confirm a proposed time
instead of sending a booking link, no repeating a follow-up's ask) are not
tied to any stage; stage-specific behaviour belongs in the sequence step's
instructions or the organization's draft instructions.

## V2 email campaigns: campaign types and four fixed agents

An AI email campaign is **V2** only when `outreach_campaigns.intelligence.context.architecture
= "v2"`. That is set at creation and copied into every revision snapshot, never
inferred. `isV2Campaign()` (`src/lib/outreach/v2/version.ts`) decides every
branch; a campaign without it takes the old path unchanged. The design and the
audit are in `docs/email/v2-compatibility.md`, the user guide in
`docs/email/campaign-types.mdx`. The approved package
(`AgentSDR_V2_Complete_Prompt_Package/`, untracked) is never committed. Its files
are copied verbatim into `src/lib/agent-prompts/v2/` with a checksum manifest.

- **Types and timing** (`outreach/v2/context.ts`, `timing.ts`; pure, DST-safe):
  - Corporate, Event and Occasion, exactly 5 steps (a first email + FU1–4), each due 09:00 in the campaign time zone.
  - Event: −21/−14/−7/−2 days from the start, +2 after the end. Occasion: offsets the operator sets.
  - An overdue step sends once inside its window. A closed window is a `schedule_missed` hold, never a catch-up burst.
  - A context edit is a new revision and retires drafts that cite the old dates.
  - A person cannot be in two V2 campaigns of different types at once, nor join a V2 campaign while open in any other started (active or paused) email campaign unless that V2 campaign allows overlap (`context.allowOverlap`, off by default). Both enrollment paths take a per-person transaction lock (`lockEnrollmentIdentities`, `outreach/v2/enrollment.server.ts`) before checking, so two enrollments at once cannot both pass. Legacy target campaigns are unaffected.
- **Agents.** Research (the "Campaign email plan") → `outreach_email_drafts` **step 0** (`agent_output`, `scripts/add-draft-agent-output.ts`), which unlocks drafting but never sending. It builds on the person's Lead research report: a person with none is researched first, once (`ensurePersonResearch`, `research/run.ts`), and the report stays on the person for every campaign. Steps 1–5 hold `subject`/`body` (Body_Text), with the whole validated output in `agent_output`. Step 0 must never reach a queue, an approval list, a count or the send path: every reader filters `step >= 1`, and `outreach_emails` has a CHECK.
- **Who writes what (V3, in progress; plan in `docs/Complete Implementation Instructions & Execution Plan`).** Nothing is written ahead: starting a campaign writes nothing, and the send worker writes each email when it is due, in manual mode too (`buildQueue.ts` queues a V2 lead whose next step has no draft; manual then waits for a person). Whether an email waits is the campaign's approval mode, never the model's `next_action`. Every new AI campaign is V2 (the create route requires a context).
  - **The live first email** is the First-touch writer's (`v2FirstTouch`, Agent 02) on its own (`generateV2FirstTouch`, `personalization.ts`), in the mandatory V3 format (`outreach/v2/format.ts`: "<First>, …" subject, "Dear", the fixed opener, ≤2-sentence intro, 2–3 bullets, one question, the fixed closure, "All the best," + signature + footer), checked by `checkDraft` and on every edit and send. The format reaches the writers through the `outreach/v2-task` prompt's `firstTouch` section and Agent 05's rule 10, never by editing the package texts. The Initial Outreach composer uses the same writer (`writeContactFirstTouch`) and shows no follow-up suggestions.
  - **A live follow-up** is the Follow-up writer's (`v2FollowUp`, Agent 03), one step at a time, written only once the email before it was sent (409 otherwise), from the emails actually sent (`record.history`), on the first email's offer and subject ("Re: " + it, threaded on it). Its format is `FOLLOW_UP_RULES` (`outreach/v2/format.ts`: no opener or closure, 2–3 new bullets, FU1–3 one question, FU4 a final note with no reply needed, 50–100 words, "All the best,", no "just checking in" or missed-email claims), reaching the writer through the `outreach/v2-task` prompt's `followUp` section and Agent 05's rule 11, and checked by `followUpFormatIssues` in `checkDraft`, on every edit and send (bullets repeated from sent emails fail, `sentBodiesBefore`). FU4 sent completes the sequence. A follow-up whose earlier sends lack their message ids is held for review, never sent as a fake reply (`v2/thread.ts`, F05).
  - **Every live draft records what it was written from** (`agent_output.versions`: strategy revision, the Campaign email plan's id and prompt version, the lead research row and digest; `draftVersions`), shown under "Written from" in the email's intelligence panel.
  - **Agent 05, the Sequence writer** (`v2Sequence`; `agent-prompts/v2/agent-05/`, `outreach/v2/sequence.ts`) writes the five-email **preview samples**: `preview_only`, keyed apart by `purpose` (`DraftPurpose`), only for leads a person picks (`PREVIEW_LIMIT` 10, job kind `preview`), never approvable, sendable or copied into a live draft, and never touching the lead. Also the Imported Leads sample (`writeContactSequence`). Its prompt is composed from the Agent 02/03 package sections. Code splits its output into Agent 02/03-shaped outputs; rules: five emails, fixed angles, one ask each, no placeholders, figures only from approved material, no "you missed/ignored my email". A rewrite changes one email and keeps the other four (`mergeRewrite`). `stepForSequence` / `sequenceForStep` are the only 0–4 ↔ 1–5 conversion.
  - **Thin research never holds** (`research/supplied.ts`): failed outside research leaves a supplied-context report (name, title, company; intent Unknown), and the writers write role- and account-based emails. Only a genuine blocker (identity conflict, no reasonable offering, a blocked record) holds.
  - A V2 campaign needs the Campaign email plan, the Sequence writer, the First-touch writer and the Follow-up writer published (`readiness.ts` `campaignAgents`); Agent Workflows lists them (`listedAgents`); the retired slots (`outreach`, `followUp`) keep their versions. "Approve and start sending" runs `reviewCampaign` and starts the campaign; first emails queue in approval order (`buildQueue.ts`). Proof: `scripts/e2e/v2-sequence-writer.ts`.
- **Delivery states** map onto existing columns: generating / ready / approved are the draft's status, awaiting approval the lead's `hold_reason`, sending the send attempt's lease, sent only after the provider's accepted answer, uncertain (reconciled, never re-sent blind) and failed (retried up to `MAX_SEND_ATTEMPTS`). Just before the provider call the scheduler re-reads the lead and campaign (active, same step, open status — a reply stops it — the draft still current, not suppressed or Do Not Contact). `scripts/e2e/v2-send-states.ts` proves S01–S05.
- **One send at a time per mailbox.** The send tick takes the mailbox's turn with a compare-and-set on `next_email_time` (Sending rule `minSendGapSeconds`, default 5 s), as `autoFollowUps.ts` does, and hands it back if nothing went out.
- **Validation** (`outreach/v2/validate.ts`, ajv Draft-07 + semantics; `actions.ts` `executionEligibility`):
  - Excerpts must be exact substrings of the subject or text.
  - Techniques come from the 33-entry register (`techniques.ts`).
  - Identity and campaign must equal the trusted record (`record.ts`; ids never come from the model).
  - Only `eligible` output is queued or sent. Preview output is always blocked.
  - Missing send prerequisites make `preview_only` drafts.
- **HTML.** Body_Text is canonical everywhere. The model's Body_HTML is never stored (replaced by its hash). Emailit sends `renderV2EmailHtml(Body_Text)` (`outreach/v2/html.ts`, the package's nested tables) plus the unsubscribe footer, kept in `outreach_emails.body_html` as the audit copy. Gmail is unchanged.
- **Prompts.** The two prompt frameworks are `legacy6` (12k characters) and `v2-10` (40k; numbered sections). The V2 sections 3 (Available Tools) and 10 (Output Format) are protected: shown read-only and stripped at run time, because the runner enforces tools and schema itself. User prompts may contain only `{{ $now.toISO() }}` and `{{ JSON.stringify($json) }}`. Agent variables (`agent-prompts/variables.ts`: `organization.name`, `campaign.*`, `event.*`, …) are a separate namespace from send-time merge tokens (`{{SIGNATURE}}`, `{{booking_link}}`, CSV fields). Preview and live build the same request (`buildAgentRequest`). Publishing needs passing type fixtures and a token budget that fits every route model (`budget.ts`). Seeds create drafts and never publish.
- **Agent 04, the Reply agent.**
  - **Scope.** It runs only for an email reply step on a thread that belongs to exactly one V2 enrollment (`outreach/v2/reply.server.ts` `v2ReplyScope`). Everything else keeps the CRM writer.
  - **Guards first** (`v2ReplyGuard`): Do Not Contact, a suppressed address, a stopped enrollment, an opt-out (`crm/optOut.ts`). They run before the agent and before the fallback.
  - **Calendar.** Operations go only through the meeting gateway, only when booking mode is `automatic`, and only when the request matches the open proposal exactly. "Booked" is stated only after `scheduling/v2Verify.ts` confirms a provider-settled proposal (request id, time within 60 s, time zone, attendee, event id). Anything else goes to Action required.
  - **Fallback.** It is the CRM writer, always held for a person (`forceReview`) and marked `response.v2.fallback`.
  - **One run per inbound** (`response.v2Claim`).
- **Proof.** `docs/email/v3-acceptance.md` maps every acceptance case of the V3 plan (R, P, I, F, C, S, B, A, D, M, T) to the test that proves it. Unit tests sit beside each module. The disposable-database e2e scripts are `scripts/e2e/v2-campaign-context.ts`, `v2-campaign-send.ts`, `v2-reply-agent.ts` and `v2-campaign-live.ts` (all three types through Emailit plus Agent 04), and `v2-prompt-editor.ts`.

## Review & Launch: one gate, per provider

"Start sending" (PATCH `status=active`) and the Review & Launch page run the
same gate, `reviewCampaign` (`src/lib/outreach/intelligence/review.ts`), which
returns `checks` (group, message, where to fix it); the page renders exactly
those. The sending rules are pure, in `src/lib/outreach/launch/checks.ts`:

- **Emailit** (the campaign has `emailit_mailbox_id`): the sender is asked
  live (`checkEmailitConnection(id, "sending")`: key accepted, domain
  verified), needs a positive daily limit, and a signed webhook that has
  delivered at least one event (`webhook_at`) — Emailit's webhook is the only
  path for replies, bounces and complaints, so without it a reply would not
  stop follow-ups. Google Workspace is never asked for. Capacity is the
  sender's limit, at most Emailit's 5,000 a day per workspace. Emailit has no
  API for credits or account approval: a 402/403 shows only at send time
  (`EmailSendError` "auth").
- **Google Workspace** (no Emailit sender): the Google integration and a
  selected, connected Gmail mailbox. With no Gmail mailbox at all the check
  says to choose a sender, not to connect Google.
- **Agents by role** (`liveCampaignAgents`): Lead research report, Campaign
  email plan, First-touch writer, Follow-up writer. The Sequence writer is
  preview-only and never gates a launch; replies stop sequences at ingest
  with no agent.
- For an AI campaign the strategy approval IS the Emailit sequence approval
  (`emailit_approval` is stamped by `approveCampaignIntelligence` and when the
  sender is chosen); only template campaigns approve a saved sequence.
- Recipient permission stays required; the Audience step's "Record
  permission" saves one statement on every open lead without one
  (`recordCampaignConsent`).

**Email test mode** (`src/lib/outbound/testMode.ts`): outside production the
email providers (Gmail, Emailit, Initial Outreach) refuse every recipient but
`OUTBOUND_TEST_RECIPIENTS` and the reserved `.test/.example/.invalid/.localhost`
domains, before any provider call, and the gate refuses to start a campaign
whose ready recipients fall outside it. `scripts/e2e/emailit-launch.ts` proves
the gate, automatic sending, delivery statuses and reply stop on a disposable
database.

## Drizzle is the only ORM

The old LinkedIn subsystem was migrated from Prisma to Drizzle; Prisma is
gone — no client, CLI, or generate step remains. The archived Prisma
migrations and schema live in `docs/prisma-history/` as the written record of
how the 11 quoted PascalCase LinkedIn tables were built; nothing there runs.

`drizzle.config.ts` sets `tablesFilter` to an allowlist (`OWNED_TABLES`) of
the application-owned snake_case tables. Tables outside it (the LinkedIn ones
and the lead database below) are never diffed or managed by drizzle-kit, so
`drizzle-kit push` cannot alter them; without the filter it sees them as
drift and offers to DROP them.

**When you add a snake_case table, add it to `OWNED_TABLES` too**, or
drizzle-kit will not manage it.

### The lead database is the one exception

`people`, `companies`, `entity_columns` and `import_runs` are scoped by
`organization_id` and are still deliberately **absent** from `OWNED_TABLES`:
they are hand-maintained through `scripts/create-lead-tables.ts` (and the
tenancy scripts).

Nothing alters them at runtime any more. Custom lead fields are keys in
`people.custom` / `companies.custom` (jsonb), defined per organization in
`entity_columns` — a key is an immutable `x_<slug>`. Each organization gets
its core registry rows on first use. Rename, archive and type change are
registry-only; a type change converts the stored values and is refused if
any cannot convert; a permanent delete strips the key from that
organization's rows. A key reaches SQL only as a bound parameter, after
matching the registry (`customFieldSql`). `bun run
scripts/check-lead-column-drift.ts` checks, across all organizations, that
`custom` keys are registered and that no stray physical `x_` column exists.

## The connection pool is a hard constraint

A PostgreSQL server's `max_connections` is shared by every deployment that
points at it, and managed databases often set it low (50 is common).
`DB_POOL_MAX` (default 8) bounds this app's single pool; before the Prisma
migration the process ran two pools, which is what made the ceiling easy to
hit, and idle connections from other deployments count against it too.

When the server is full, every query in the app fails at once with:

```
remaining connection slots are reserved for roles with the SUPERUSER attribute
```

That error means capacity, not a code bug — it shows up on every table at
once. Before raising `DB_POOL_MAX`, check
`pg_stat_activity`, and remember a rolling deploy briefly runs two containers.

## `.server.ts` siblings exist for a reason

`postgres.js` cannot be bundled for the browser. Where a module holds both
pure helpers and database calls, and a client component imports the pure
half, the queries live in a `.server.ts` sibling, e.g.:

- `channels/rules.ts` / `rules.server.ts`
- `crm/inboxContext.ts` / `inboxContext.server.ts`
- `calcom/bookingLinks.ts` / `bookingLinks.server.ts`

Adding a `db` import to one of the client-safe modules breaks the build with
`Module not found: Can't resolve 'fs'` — put the query in the `.server`
sibling instead. A `import type` from a query module is always safe; it
erases at compile time.

## Branch, PR, CI, then deploy by hand; push only when asked

Changes reach `main` through a pull request whose CI is green (`ci.yml`;
its `required` job needs every other job, including the throwaway staging
stack in `staging.yml`). No human review is required while there is one
developer. The repository is private on GitHub Free, so branch protection
is not available: the gate is `deploy.yml`, which deploys a commit only if
it is on `main` and its `required` check run succeeded for that exact SHA.

Production deploys are manual (`deploy.yml`, workflow_dispatch with the
SHA; `rollback` redeploys the previous image digest). On OCI nothing
deploys on push. The runbook is `docs/deploy-oci.md`. Until production
has moved there, a host with a Git integration (Vercel, a VPS hook) may
still deploy every push to `main`.

**Do not push** until the user explicitly asks; then push everything at
once. Committing itself needs no confirmation. Never force-push or delete
`main`.

Keep `npx tsc --noEmit` passing before each commit.

## Responsive layout

The shell (`AppShell.tsx`) shows the sidebar beside the page from `md`, as
the icon rail between `md` and `lg` (expanding there is not stored), and
below `md` a top bar whose menu opens it as a drawer. Pages must fit 320 px
without sideways scrolling; wide tables scroll inside their own wrapper.
Two traps are fixed once in `globals.css`, so do not undo them: a fieldset's
default `min-inline-size: min-content`, and `sr-only`'s missing offset, which
let a hidden label at the end of a wide row escape its scroller and widen
the page. A responsive grid needs a base `grid-cols-1` (`minmax(0,1fr)`), or
its implicit `auto` column refuses to shrink below its content. Small
controls get a 24 px+ touch area with an invisible `after:` inset rather
than a bigger look. `scripts/e2e/responsive-audit.ts` (headless Chrome over
the DevTools protocol, local server only) checks a list of pages at 320–2560
px for overflow and, with `AUDIT_TARGETS=1`, for targets under 24×24.

## Tests run under bun, both halves of them

`npm test` is `bun test --conditions=react-server` — about 1,400 tests across 175 files.

The suite is split between two runners by history: roughly half the files
import `bun:test` and half import `node:test`. Bun runs both, so this is not
worth converting. `node --test` is not an option — it dies on the first
`bun:test` import with `ERR_UNSUPPORTED_ESM_URL_SCHEME`.

`--conditions=react-server` is required, not decorative: nine files reach a
module that imports `server-only`, which throws outside that condition. The
`scripts/` entries above pass the same flag for the same reason.

## Retired: calling, LinkedIn and WhatsApp

AI and rep calling (calling stations, the recorder extension, the call
worker, the rep dialer), LinkedIn, WhatsApp messaging and campaigns, the
Unipile and Cloudflare R2 integrations, the Modules switch and domain
qualification were removed in December 2026. AgentSDR is email-only.

- **The data stays.** Their tables are never dropped by code; definitions
  live in `src/lib/retired/{linkedin,whatsapp,calls,modules}.ts` so the
  tenancy registry, `OWNED_TABLES`, organization deletion and old CRM
  history can still read them. Nothing writes to them. Dropping them needs
  a backup and an explicit go-ahead.
- **Old CRM history stays readable.** Call, LinkedIn and WhatsApp messages
  and calls already on a record still show (`retired/callLabels.ts` holds the
  labels). Sending on a retired channel throws `DefiniteCrmSendError` ("…
  sending was retired; reply by email instead"), and the auto follow-up
  sender never takes a non-email draft.
- **Offboarding** still inventories old call recordings in R2 but cannot
  delete them without the R2 integration: they are reported skipped, to be
  removed from the bucket by hand.
- The migration scripts that built those tables stay in `scripts/`.

## Graphify: a local, code-only dependency graph

Graphify (`graphifyy` on PyPI) is installed locally via `pipx install
graphifyy` for this pilot — local only, code-only, manual refresh, no
hosted MCP, no LLM backend, no git hooks. Exact refresh and query commands
live in `.claude/skills/graphify/SKILL.md`, not here. Its output
(`graphify-out/`) is gitignored and disposable — never commit it, and
rebuild it with the skill's refresh command rather than assuming it exists.
`outline`/`importers`/`chain` merge same-named files (e.g. the four
`worker.ts`), and SQL plus any `build`/`dist`/`target` directory are not in
the graph — treat graph answers as candidates and confirm with `rg` before
editing.

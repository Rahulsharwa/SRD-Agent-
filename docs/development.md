---
title: "Development"
description: "Local setup, scripts, tests, database changes and code conventions."
icon: "code"
---

How to run AgentSDR locally, test it, and change it. Read
[architecture.md](architecture.md) first for the shape of the code.

## Prerequisites

- [Bun](https://bun.sh) 1.2 or newer (`packageManager` is `bun@1.3.14`). The
  repository's scripts and test runner use Bun.
- Node.js 20.9 or newer (`.nvmrc` pins 24). Next.js runs on it.
- A local PostgreSQL 16+ server and an empty database.
- `pg_dump` at least as new as your server, only if you regenerate
  `db/schema.sql`.

## Local setup

```sh
git clone https://github.com/Kandid-ai/AgentSDR.git
cd AgentSDR
bun install
createdb agentsdr                  # or any empty database
cp .env.example .env.local
```

Edit `.env.local`. For local development you need:

| Variable | Local value |
|---|---|
| `DATABASE_URL` | `postgres://user:password@localhost:5432/agentsdr` |
| `DATABASE_SSL` | `disable` (a local server rarely has TLS) |
| `BETTER_AUTH_SECRET` | any 32+ character string |
| `BETTER_AUTH_URL` | `http://localhost:3000` |
| `INTEGRATION_CREDENTIALS_KEY` | any long random string |
| `UNSUBSCRIBE_SECRET` | any random string, if you will send email |

`RESEND_API_KEY` can stay empty: sign-up and invitation emails are written to
the terminal running the dev server. The other variables
are optional ([configuration.md](configuration.md)). Third-party services are
connected in Settings once the app runs, not here.

Then create the schema and start the app:

```sh
bun run db:setup          # applies db/schema.sql + db/seed.sql to an EMPTY database
bun run db:seed:demo      # optional: demo user and a fictional organization
bun run dev               # http://localhost:3000
```

`db:seed:demo` creates `demo@example.com` with password `demo-password-123` in
"Northwind", a fictional company with three months of outbound on every
channel (scripts/db/demo/). Add `DEMO_MODE=true` to browse it the way the
public demo does: no sign-in, read-only ([Public demo](self-hosting/demo.mdx)). Without it,
sign up at `/sign-up` yourself (the verification link appears in the dev server
log) and create an organization at `/onboarding`.

`db:setup` refuses a database that already has tables. To start over, drop and
recreate the database.

## Organization Intelligence

Existing installations can apply the additive migration with
`bun run scripts/create-organization-intelligence.ts`. A fresh install uses
`db/schema.sql`. Owners and admins manage the profile at
`/settings/organization-intelligence`.

Each approval writes a new immutable PostgreSQL revision, recording its
organization, approver, and approval time. A past revision can be loaded
as a draft and approved again. Agent services can obtain the approved
revision through `approvedOrganizationProfile()` or read a specific
version inside the organization scope.

Website analysis uses the existing verified OpenRouter connection and
default model. It reads up to four public HTTPS pages and allows redirects
only within the company domain. The server pins HTTP connections to
checked DNS answers. The model's factual extracts must match the cited
page text. Inferred audiences are shown separately for independent review.
Analysis itself does not write an approved profile. The user chooses
findings, reviews the draft, and explicitly approves it.

Baserow remains the intended operational CRM for the later phases.
The remaining implementation order is AI model configuration and API cost
tracking, prompt configurators and fixed workflows, imported lead research,
initial outreach, follow-up scheduling, reply and calendar handling, and
end-to-end auditing.

## AI models and API usage

Apply `bun run scripts/create-agent-models-and-usage.ts` on an existing
database. Fresh installations pick up both tables from the schema snapshot.
This uses the existing PostgreSQL and OpenRouter connection settings.

Owners and admins configure independent, versioned model choices for the
research, outreach, follow-up, reply, and configurator roles at
`/settings/agent-models`. First enable the desired OpenRouter models under
AI provider settings. Tests use explicit sample inputs and may consume
OpenRouter credits. The playground reports structured-output validity,
latency, tokens, and cost when the provider reports it.

The usage ledger records scoped OpenRouter requests, Gmail SDK operations,
and the Phase 1 provider connection checks for Emailit, Apify, SignalHire,
EmailVerify, and Baserow. It stores request metadata and provider usage
figures. It never stores request bodies, prompts, or credential headers.
The dashboard is at `/analytics/api-usage`. Unknown costs stay unavailable.
The model playground can record catalogue rates and a token-only estimate
when provider cost is absent and cached or reasoning tokens are absent.

Spending rules use recorded USD costs within UTC daily or monthly windows.
They can show threshold alerts, pause inference, or require approval to resume
for the current period. Already-running requests and unreported provider
costs can put recorded spending over the limit. Agent-scoped rules depend
on caller attribution. Gmail monitoring remains available while inference
is paused.

Operational lead research, outreach, follow-up, reply, Calendar, and their
cost-per-outcome metrics are later stages. The current integration overview
preserves each provider's existing configuration path.

## Agent workflows and prompt versions

Apply `bun run scripts/create-agent-prompt-configurators.ts` on existing
databases. Fresh installs use the updated schema snapshot.
The admin workspace at `/agent-workflows` has distinct prompt versions for
research, initial outreach, follow-up, and reply management. A configuration
proposal uses the configurator model and approved organization context.
Sandbox tests use the selected agent model, a fictional user sample, and a
fixed result schema. Both operations are billed through the workspace
OpenRouter configuration.

A proposal stays separate until loaded into the editor. Saving creates a
version. Approval and publication are explicit actions on that immutable
version. Restoring copies the earlier content into a fresh draft. Each
sandbox run records its role, model, status, and prompt/profile revision
when available, and shares an execution ID with API usage. Raw test inputs
and outputs are excluded from the run table.

The fixed workflow view describes the sandbox steps. The Phase 1 visual
workflow drafts are in Settings. Operational imported-lead runs also appear
in Agent Workflows and use the published prompt for their role.

## Imported Leads CRM

Apply `bun run scripts/create-imported-lead-verifications.ts` to existing
databases. PostgreSQL records provider verification against the current
address and Baserow table/row identity. Baserow holds the lead and its
research and verification status.

1. Download the **CRM table template** from **Imported Leads CRM**. In Baserow,
   import it as a new table using the first row as field names. Use text or
   long-text fields. Use long text for research reports, source evidence, and
   notes.
2. In **Settings → Baserow**, select that table. Give the database token read,
   create, and update permission for the CRM table, and read permission for
   any other Baserow tables used as import sources. Bulk and individual lead
   deletion also require delete permission for the CRM table.
3. In **Imported Leads CRM → Import leads**, choose a CSV, an Excel sheet, or
   another Baserow table. Review the suggested mapping, preview validation and
   duplicates, and confirm the import. A batch supports up to 500 source
   records. The report is downloadable after preview and after writing.
4. Approve the Organization Intelligence profile, select the research model,
   and publish the Research prompt in Agent Workflows. The research response
   uses a detailed schema. Configure the research model with enough output
   tokens for a report and any reasoning tokens it uses.
5. Optionally configure Apify and SignalHire in **Settings → Tools**. For
   Apify, enter an actor you are authorized to use, the actor's documented
   input and dataset mapping, and exact approved hostnames. Website research
   evidence comes from these hostnames. A newly identified LinkedIn profile
   requires a unique match on name, employer and position. SignalHire uses its
   synchronous Person API for the matched profile and records the documented
   per-success credit usage. Configure EmailVerify to verify the current
   address independently of enrichment.

The research queue shows pending, failed, and partial records. Run research
or email verification on a selected page of leads, or use the corresponding
lead detail actions. Detail history is pulled from existing AgentSDR records
linked by the workspace's email or LinkedIn identity. Saved list views are
scoped to the user and organization in the current browser.

The eligibility check combines fresh identity, contact-policy, suppression,
and active or paused enrollment lookups with the provider verification
record for the current address. The three-message sequence preview remains a review-only action.

Provider references: [Baserow Database API](https://baserow.io/user-docs/database-api),
[Apify actor runs](https://docs.apify.com/api/v2/actor-run-sync-get-dataset-items-post),
[SignalHire Person API](https://docs.signalhire.com/person-api/retrieve-person), and
[EmailVerify instant verification](https://www.emailverify.io/docs/instant-verification-api/).

## Initial Outreach

Apply `bun run scripts/create-initial-outreach.ts` to an existing development
database. Open an imported lead’s **Initial Outreach Composer** and review
and approve the current research. Generation uses the published Initial
Outreach prompts and approved Organization Intelligence. Draft edits create
a new version, with matching plain-text and validated 600px table HTML.
The final sent content includes the unsubscribe link.

**Settings → Email → Initial outreach** stores the workspace default
and overrides for individual email campaigns. Manual approval is the
default. The composer’s **Generate and send** action is available for
active automatic campaigns and runs generation and validation before
checking the recipient and dispatching the initial email. Existing campaign
sequence scheduling continues through its own workflow.

Sending requires a verified eligible recipient, a public HTTPS app URL
for unsubscribe links, and an **Initial Outreach History** text or long-text
field on the configured Baserow CRM table. The Baserow table template
includes this field. Gmail reuses the existing Workspace OAuth delegation
and mailbox settings, supports plain text or HTML, and can retrieve replies
for its recorded thread. Emailit sends multipart text and HTML.

Emailit acceptance records the provider ID, RFC Message-ID and provider
timestamp. The response is encrypted because it contains a provider token.
Delivery and bounce states can be refreshed from the composer. Optional
signed Emailit webhooks use
`/api/outreach/webhooks/emailit/<organizationId>` and the runtime
`EMAILIT_OUTREACH_WEBHOOK_SECRETS` JSON mapping. Subscribe to delivered,
bounced, complained, failed, and suppressed events. A Baserow sync failure
leaves the stored send record available for retrying the history update.
Uncertain sends are held for confirmation to avoid duplicate emails.

Provider references: [Emailit email API](https://emailit.com/docs/api-reference/emails/)
and [Emailit signed webhooks](https://emailit.com/docs/webhooks/).

## Scripts

All from `package.json`. `bun run <name>`.

| Script | What it does |
|---|---|
| `dev` | `next dev` on port 3000. Also starts the enrichment and CRM workers. The outreach scheduler is production-only. |
| `build` | `next build` (standalone output). |
| `start` | `next start`. |
| `lint` | `eslint`. |
| `typecheck` | `tsc --noEmit`. |
| `test` | `bun test --conditions=react-server` (see below). |
| `db:setup` | Create the schema in an empty database. |
| `db:schema:dump` | Regenerate `db/schema.sql` from a migrated database. |
| `db:check` | Audit the database against the tenancy registry (`scripts/check-organization-scope.ts --contract`). |
| `build:recorder` | Build the WhatsApp recorder extension into `extensions/whatsapp-recorder/dist`. |
| `rotate:integration-credentials` | Re-encrypt stored integration credentials after a key change. |
| `test:integrations:live` | Call real enrichment providers with a test person (needs `LIVE_TEST_PERSON` or `--person`); not part of the test suite. |
| `preflight:people`, `postflight:people`, `snapshot:outreach`, `audit:*`, `replay:linkedin-webhooks`, `cleanup:crm-identity`, `resolve:legacy-linkedin`, `rollback:people`, `export:people-reconciliation` | Tooling from the unified-People data migration. Run only if you are reading [design/people-migration-cutover-rollback-runbook.md](https://github.com/Kandid-ai/AgentSDR/blob/main/docs/design/people-migration-cutover-rollback-runbook.md). |

## Testing

```sh
npm test            # same as: bun test --conditions=react-server
bun test --conditions=react-server src/lib/outreach     # a subset
```

- The suite runs under **Bun**. Roughly half the files import `bun:test` and
  half import `node:test`; Bun runs both. `node --test` does not work (it fails
  on the first `bun:test` import).
- `--conditions=react-server` is required: several modules import
  `server-only`, which throws outside that condition. The scripts in `scripts/`
  that call app code pass the same flag.
- Tests that call library code which reads the organization scope run inside
  `runInOrganization("00000000-0000-0000-0000-00000000000a", ...)`.
- No test needs a database or network.

### Auth policies test

`scripts/e2e/auth-policies.ts` checks the sign-up modes (`AUTH_SIGNUP`),
organization creation and the platform operator through Better Auth against a
real database. It needs a freshly set-up empty database (`bun run db:setup`),
because it asserts on the "first account" and "first organization" rules, needs
no server, and refuses to run unless `DATABASE_URL` points at localhost. CI
runs it.

```sh
bun --conditions=react-server scripts/e2e/auth-policies.ts
```

### Tenancy isolation test

`scripts/e2e/tenancy-isolation.ts` checks, end to end, that a member of a
second organization cannot see, change or count anything of the first. It
drives a **running server** over HTTP:

```sh
# terminal 1: a server on a disposable, populated local database, with sign-up
# open so the test can create organization B (it is invite-only by default)
AUTH_SIGNUP=open bun run dev -- -p 3100
# terminal 2:
BASE_URL=http://localhost:3100 \
INITIAL_OWNER_EMAIL=... INITIAL_OWNER_PASSWORD=... \
bun run --conditions=react-server scripts/e2e/tenancy-isolation.ts
```

Organization A is the one flagged initial (an install migrated from the
single-workspace version), otherwise the first one the owner owns, so a fresh
database with `bun run db:seed:demo` works with `demo@example.com` /
`demo-password-123`. It signs in as organization A's owner, creates a second user and organization,
and fires reads and writes at A's ids, scanning every response for A's
identifiers. It **refuses to run unless `DATABASE_URL` points at localhost**
(exit code 2), because it creates users and sends mutations. Set
`ISOLATION_SKIP_WRITES=1` to skip the write phase.

## Typecheck and lint

```sh
npx tsc --noEmit      # or: bun run typecheck. Must pass before committing.
bun run lint
```

## Changing the database

The schema's history is the set of migration scripts in `scripts/`; Drizzle
definitions in `src/lib/**/schema.ts` are kept in sync by hand;
`db/schema.sql` is generated. To change the schema:

1. Write a migration as a new **TypeScript** file in `scripts/`, run with
   `bun run scripts/<name>.ts`. It loads `.env.local`, connects with
   `DATABASE_URL`, guards DDL with `IF NOT EXISTS` / `IF EXISTS`, and is safe to
   re-run. Seed scripts upsert rather than blind-insert.
2. Update the matching Drizzle schema in `src/lib/<domain>/schema.ts`.
3. Apply the migration to your local database.
4. Regenerate the snapshot: `bun run db:schema:dump`, and commit
   `db/schema.sql` together with the migration and the Drizzle change.
5. If you added a table, classify it in `src/lib/tenancy/registry.ts` (scoped,
   inherited, global, auth or legacy), and add a snake_case table to
   `OWNED_TABLES` in `drizzle.config.ts` (except the lead-database tables, see
   [database.md](database.md)). Give every scoped table an `organization_id`
   with an index.
6. Run `bun run db:check`. It fails if a table is unclassified or a scoped table
   is missing its organization column.

Reference rows every install needs go in `db/seed.sql`.
See [database.md](database.md) for the reasoning and caveats.

## Code conventions

- **TypeScript only.** New code is `.ts` / `.tsx`, including scripts. Do not add
  `.js` or `.mjs` files. (Existing older scripts are `.js`.)
- **Tenancy.** Every query of a scoped table filters with `inOrg(table)`;
  every insert sets `organizationId: currentOrganizationId()`; an id from
  another organization answers 404, not 403. API routes open the scope with
  `withOrgContext`; workers and webhooks resolve the organization from the data
  and call `runInOrganization`. Full rules:
  [multi-tenancy/conventions.md](multi-tenancy/conventions.md).
- **Integrations.** Never read a third-party key from `process.env`. Use
  `getPlatformCredentials` / `requirePlatformCredentials` from
  `src/lib/platform/credentials.ts`; user-facing routes answer 409 when it is
  not connected and background jobs return early.
- **Drizzle is the only ORM.** No Prisma.
- **`.server.ts` siblings.** `postgres` cannot be bundled for the browser. When
  a module has pure helpers a client component imports and database calls,
  put the queries in a `.server.ts` sibling (for example
  `src/lib/linkedin/inviteRetry.ts` and `inviteRetry.server.ts`). Adding a `db`
  import to a client-safe module breaks the build with `Can't resolve 'fs'`.
  `import type` from a query module is always safe.
- **Two `cn()` helpers.** `@/utils/cn` extends tailwind-merge with the AlignUI
  typography groups; `@/lib/linkedin/utils` is plain `twMerge(clsx())`. They
  are not interchangeable: keep LinkedIn components on the latter.
- **Connection pool.** Do not create another `postgres()` pool in app code; use
  `db` from `src/lib/db.ts`.
- **Commits.** One logical change per commit, with a message in the form
  `Area: summary` (for example `Outreach: skip suppressed addresses`).

## Recorder extension

```sh
bun run build:recorder
```

builds `extensions/whatsapp-recorder/src/{background,wa-hook,wa-agent,bridge}.ts`
into `extensions/whatsapp-recorder/dist/` (gitignored) and copies
`static/` (manifest and icons) next to it. Load `dist/` as an unpacked
extension at `chrome://extensions`. It imports `src/lib/calls/contract.ts`; keep
that file free of runtime imports. The origins it accepts are the built-in
ones in `src/origins.ts` (in sync with `static/manifest.json`) plus any added
on its Options page, which needs no rebuild. It depends on WhatsApp Web's English labels ("Voice call", "End call").

## Documentation

`docs/` is also a [Mintlify](https://mintlify.com) site: `docs/docs.json` holds
its navigation, and `docs/.mintignore` keeps internal records (design history,
maintainer notes, migration runbooks) off it. Pages are Markdown (`.md`) or
MDX (`.mdx`) with `title` and `description` frontmatter. A page appears in the
sidebar only once it is listed in `docs.json`.

```sh
cd docs
npx mint dev            # preview at http://localhost:3000
npx mint validate       # the build, in strict mode
npx mint broken-links
```

In MDX, `{` starts an expression: write merge fields as inline code
(`` `{{firstName}}` ``). Link between pages with relative `.md` paths in the
Markdown pages and root paths (`/email/campaigns`) in the MDX ones.

## Two-way Emailit campaigns

Apply `bun scripts/add-emailit-campaigns.ts` to an existing database. Fresh installations receive the same schema from `db/schema.sql`. The migration adds Emailit connection configuration, campaign approval, enrollment permission and routing, message delivery tracking, and webhook deduplication and retry fields to the existing data model.

An administrator can open **Campaigns → Connect Emailit**, save a Full Access API key and sender details, and copy the generated webhook URL. The webhook ID, signing secret, inbound DNS and incoming-mail checks are optional for connecting and sending. The connection becomes active after the API key is verified; a campaign still requires a verified outgoing sender domain before it can send. To enable replies and delivery/tracking updates later, register the displayed AgentSDR webhook URL in Emailit, enter its webhook ID and signing secret, configure the inbound subdomain and add an MX record pointing to `inbound.emailitmail.com` with priority `10` and automatic TTL. Keep existing root-domain MX records in place. Subscribe the webhook to `email.received` and the supported delivery and tracking events (`email.accepted`, `email.delivered`, `email.loaded`, `email.clicked`, `email.bounced`, `email.complained`, `email.unsubscribed`, `email.failed` and `email.suppressed`). Send a test message to the inbound subdomain and check that the connection reports incoming mail received. [Inbound setup](https://emailit.com/docs/inbound/set-up/) · [Webhook requests](https://emailit.com/docs/webhooks/webhook-requests/)

The webhook requires a public HTTPS origin. Set the existing `BETTER_AUTH_URL` to the public HTTPS origin. `NEXT_PUBLIC_APP_URL` is the fallback. A local connection page on port 3000 can manage settings, but Emailit needs a reachable callback URL to deliver live events. The existing `OUTREACH_TICK_SECRET` protects the background tick used for retries, campaign dispatch and scheduled replies. The integration uses the existing encrypted integration storage and needs no Emailit-specific environment variable. The standalone Initial Outreach composer has its own webhook configuration.

Choose a saved Emailit connection when creating a campaign or from the campaign’s email configuration. Save the campaign as a draft, record permission for its recipients in the Leads tab, and approve the saved sequence. Webhook ID and signing secret are optional for connecting and sending. Add them later to receive replies and delivery events. An operator can generate an initial draft using a published Outreach Agent prompt and approved Organization Intelligence. An edit to the saved sequence requires a fresh approval. Campaign messages have an enrollment-specific Reply-To address. Matched inbound replies stop campaign follow-ups and go to the CRM Reply Agent when appropriate. Operators can review and send, schedule, regenerate, reject or resolve from the inbox. The **Unassigned** section supports manual matching by campaign enrollment ID. Emailit campaigns are limited to permitted recipients. [Emailit acceptable use policy](https://emailit.com/acceptable-use-policy/)

| Method | Route | Use |
| --- | --- | --- |
| GET, PUT, POST | `/api/outreach/emailit` | List and save connections, run verification, reconcile recent inbound messages, retry failed events and assign messages |
| GET, PUT, POST | `/api/outreach/campaigns/[id]/emailit` | Read campaign configuration and metrics, select a sender, record recipient permission, approve a sequence or generate an initial draft |
| POST | `/api/outreach/webhooks/emailit/campaign/[id]` | Accept signed Emailit events. The ID is the connection mailbox ID |
| GET | `/api/outreach/emailit/messages/[id]/raw` | Download the original `.eml` for a stored inbound Emailit message |
| POST | `/api/outreach/inbox/leads/[id]/reply?emailitThread=[enrollmentId]` | Reply or schedule a reviewed draft in the specified enrollment |

An API acceptance records a submission. Separate webhook events update delivery status and signal opens or clicks. Use **Recover incoming mail** to look for recent inbound messages still held by Emailit. Use **Retry failed events** after fixing credentials or a provider outage. Failed or uncertain reply sends remain available for operator review. [Email API](https://emailit.com/docs/api-reference/emails/)

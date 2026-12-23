---
title: "Architecture"
description: "How the app is put together: request flow, background work and the data model."
icon: "blocks"
---

The platform is **one Next.js 16 App Router application** (React 19, TypeScript,
Tailwind) on **one PostgreSQL database**, accessed through Drizzle ORM and the
`postgres` driver. It runs as a single Node/Bun process. There is no message
broker and no separate worker deployment: background work runs inside the app
process, plus a few HTTP endpoints that an external scheduler calls.

The product covers: a lead database (People and Companies), enrichment tables,
email outreach, Lead Discovery, an AI-assisted CRM
with a master inbox, and analytics. Every piece of business data belongs to one
**organization** (a tenant).

## Overview

```
                 Browser                       External services
                    |                      Google (Gmail, Pub/Sub push)
                    v                      Emailit, Cal.com
        +------------------------+         OpenRouter (all LLM calls)
        |  src/proxy.ts          |         Langfuse (prompts, traces)
        |  cookie present? public|<------  Resend (auth email)
        |  paths, job secrets   |         Enrichment providers
        +-----------+------------+                 ^        |
                    |                              |        | webhooks
        pages (src/app/**)   API routes (src/app/api/**) <---+
                    |             |
                    v             v
        requireOrgContext / withOrgContext     <- session + membership + role
                    |
                    v
        runInOrganization(orgId, ...)          <- AsyncLocalStorage scope
                    |
                    v
        src/lib/<domain>  ->  Drizzle (src/lib/db.ts, one pool)  ->  PostgreSQL

   Started at boot by src/instrumentation.ts (same process):
     outreach scheduler (prod) | enrichment worker | CRM worker
     scheduled jobs (prod): daily rollover per organization, CRM
     follow-ups, Lead Discovery, monitoring, pruning (src/lib/scheduler)
   Also callable by hand or an external cron (optional secrets):
     /api/outreach/{build-queue,mailboxes/watch}, /api/runtime/background-pass
```

## Directory map

```
src/app/                 Pages (App Router) and API routes
  api/                   Route handlers, grouped by domain (see below)
  settings/              Settings pages; each has an @modal/(.)settings twin
  leads/ tables/ crm/ outreach/ lead-discovery/ analytics/ social/
  sign-in, sign-up, onboarding, accept-invitation, ...   Auth pages
  unsubscribe/           Public unsubscribe page
src/lib/<domain>/        Business logic, schema and queries per domain
src/components/          React components, mostly one folder per domain
src/proxy.ts             Request gate (Next.js middleware)
src/instrumentation.ts   Starts the in-process workers
scripts/                 One-shot migrations, audits, db tooling, e2e
scripts/db/              setup.ts (fresh database), dump-schema.ts
db/                      schema.sql (generated), seed.sql (reference rows)
docs/                    This documentation
```

### `src/lib/<domain>`

| Folder | What it holds |
|---|---|
| `auth/` | Better Auth server and client, permissions (owner, admin, member), `requireOrgContext` and friends, auth email, auth tables |
| `tenancy/` | The organization scope (`scope.ts`) and the table registry (`registry.ts`) |
| `platform/` | Google Workspace, Cal.com and Langfuse connections: catalog, credential store, live verification, client factories |
| `integrations/` | Enrichment providers used by Tables, encrypted credential store |
| `ai/` | OpenRouter connection, BYOK settings, model catalog, the one runtime all model calls go through |
| `leads/` | The lead database: People and Companies, identity, imports, runtime custom columns |
| `grid/` | Tables: workbooks, columns, cell runners, formulas, the enrichment worker and its queue |
| `outreach/` | Email: mailboxes, campaigns, sequences, queue building, scheduler, Gmail send and sync, unsubscribe |
| `calcom/` | Cal.com booking links and the booking webhook |
| `retired/` | Table definitions (and labels for old CRM history) of the retired LinkedIn, WhatsApp, calling and Modules features; nothing writes to them |
| `crm/` | CRM: pipelines, records, conversations, classification and drafting jobs, sequences, knowledge, AI instructions, worker |
| `inbox/` | Master Inbox queries, notes, tasks and inbound-delivery diagnostics |
| `analytics/` | Dashboard queries (overview and email) |
| `migration/` | Kill switches (`PAUSE_*`) from the unified-People migration |
| `email/`, `format/`, `http/` | Small shared helpers (HTML to text, contact formatting, request validation) |
| `db.ts`, `schema.ts`, `queries.ts` | The single Drizzle pool; the schema entry point that re-exports every domain schema; shared queries |

### `src/app/api`

Route handlers are grouped by domain: `auth` (Better Auth), `grid`, `leads`,
`outreach`, `crm`, `analytics`, `ai`, `settings`, `lead-discovery`, `social`,
`v1` (the public API), `mcp`, `webhooks` (Cal.com, Calendly, Baserow, Zernio),
plus `nav` (the sidebar counts). Which of these are public
is listed at the top of `src/proxy.ts`.

## Request flow

1. **`src/proxy.ts`** runs first. It lets through a short list of public paths
   (auth pages and endpoints, provider webhooks, the public API and MCP,
   unsubscribe pages, static files). For `/api/runtime/background-pass` it
   accepts `Authorization: Bearer $CRON_SECRET`. Everything else needs a Better Auth
   session cookie; without one, pages redirect to `/sign-in` and APIs answer
   401. This check is optimistic only: it does not validate the session. It also
   applies the migration kill switches.
2. **The route or page** calls `requireOrgContext(request)` /
   `withOrgContext(request, fn)` (API) or `requirePageOrgContext()` (pages)
   from `src/lib/auth/context.ts`. This validates the session, reads the active
   organization, and re-reads the member's role from the database on every call,
   so removing someone takes effect immediately. Failures become 401, 403 or 409
   JSON.
3. **`withOrgContext`** opens an `AsyncLocalStorage` scope with
   `runInOrganization(orgId, fn)`. Code in `src/lib/` never takes the session:
   it reads the organization from the scope (`currentOrganizationId()`), which
   is what lets workers and webhooks reuse it. Reading the scope outside one
   throws.
4. **Queries** filter every scoped table with `inOrg(table)`, and inserts set
   `organizationId: currentOrganizationId()`. An id from another organization is
   simply not found (404).
5. **Drizzle** sends SQL through the one pool in `src/lib/db.ts`.

The full rules are in [multi-tenancy/conventions.md](multi-tenancy/conventions.md).

## Background work

| Mechanism | What | Where |
|---|---|---|
| In-process, started by `src/instrumentation.ts` | Outreach scheduler (production only; one tick a minute), enrichment worker (claims with `SKIP LOCKED`), CRM worker (durable job queue, `SKIP LOCKED`) | `src/lib/outreach/internalScheduler.ts`, `src/lib/grid/worker.ts`, `src/lib/crm/worker.ts` |
| External scheduler calling HTTP (optional) | Daily email queue rebuild, Gmail watch renewal, the background pass on a serverless host | [self-hosting.md](self-hosting.md#scheduled-jobs) |
| Inbound webhooks | Gmail Pub/Sub, Emailit, Cal.com, Calendly, Baserow, Zernio | [integrations.md](integrations.md) |

Workers and webhooks have no session. They resolve the organization **from the
data** (mailbox, Emailit sender, grid job, CRM job) and run each
item inside `runInOrganization`. Every loop claims its work in the database
(the outreach scheduler through each mailbox's compare-and-set turn, `SKIP LOCKED`
queue rows and the unique (lead, step) claim), so several app instances may run
at once; `scripts/e2e/multi-instance-send.ts` proves no email goes twice. On
SIGTERM an instance stops taking work and drains it (`src/lib/runtime/shutdown.ts`).

## Auth and tenancy

Better Auth provides email and password (verified by email), optional Google
sign-in, organizations and teams. Roles are owner, admin and member: members use
the product; owners and admins also manage integrations, AI settings, members
and teams. Better Auth tracks the active organization on the session; scoping
data to it is done by this codebase (`src/lib/tenancy`), not by the library.
Each table is classified in `src/lib/tenancy/registry.ts` as scoped (has its own
`organization_id`), inherited (scoped through a NOT NULL parent), global, auth
or legacy, and `bun run db:check` fails if a table is unclassified. See
[multi-tenancy/conventions.md](multi-tenancy/conventions.md) and
[multi-tenancy/plan.md](multi-tenancy/plan.md).

## AI assistants (MCP)

`/api/mcp` is a Model Context Protocol server over Streamable HTTP, so an AI
assistant can work the CRM Action required queue. Sign-in is OAuth served by
Better Auth's MCP plugin (`@better-auth/mcp`), with dynamic client
registration. Each connection carries scopes (`crm:read`, `crm:write`,
`crm:send`) and each tool is offered only if the scope allows it. API keys
carry scopes too and can be sent as a Bearer header instead. Every call runs
inside the organization the person chose when connecting, and what it does is
recorded in the CRM timeline. See [mcp.mdx](mcp.mdx).

## Integrations store

Platform integrations (Google Workspace, Cal.com, Langfuse) are one row each per
organization in `grid_providers` (key `platform-<key>`), with the credentials
encrypted in `grid_provider_credentials` using `INTEGRATION_CREDENTIALS_KEY`
(AES-256-GCM). Reads are cached 30 seconds per process. OpenRouter and the
enrichment providers use the same tables. Code that calls one of these services
asks `src/lib/platform/credentials.ts` (`getPlatformCredentials`,
`requirePlatformCredentials`, `isPlatformConnected`) inside the organization
scope, and never reads keys from `process.env`. See
[integrations.md](integrations.md).

## Data model overview

84 tables in `db/schema.sql`. By domain:

| Domain | Tables |
|---|---|
| Auth and tenancy | `users`, `sessions`, `accounts`, `verifications`, `organizations`, `members`, `invitations`, `teams`, `team_members` |
| Lead database | `people`, `companies`, `entity_columns` (the registry of runtime-added columns), `import_runs` |
| Tables (enrichment) | `grid_workbooks`, `grid_folders`, `grid_tables`, `grid_columns`, `grid_rows`, `grid_jobs`, `grid_cell_runs`, `grid_providers`, `grid_provider_credentials` |
| Email outreach | `outreach_mailboxes`, `outreach_campaigns`, `outreach_leads`, `outreach_emails`, `outreach_mailbox_queue`, `outreach_suppression_list` |
| Retired, data kept, never written: LinkedIn (quoted PascalCase) | `Campaign`, `CampaignAccount`, `Connection`, `JobLog`, `JobRun`, `Lead`, `LinkedInAccount`, `Message`, `SearchBatch`, `SearchQuery`, `SearchResult`, `WebhookEvent` |
| Retired: WhatsApp | `whatsapp_accounts`, `whatsapp_chats`, `whatsapp_messages`, `whatsapp_campaigns` and its tables |
| Retired: calling | `call_sessions`, `call_campaigns`, `call_campaign_contacts`, `call_messages`, `calling_stations` and the rest |
| CRM | `crm_pipelines`, `crm_records`, `crm_conversations`, `crm_conversation_messages`, `crm_classifications`, `crm_drafts`, `crm_jobs`, `crm_tasks`, `crm_notes`, `crm_sequences` and its step, version and run tables, `crm_knowledge_documents` and versions, `crm_settings`, `crm_categories`, `crm_subcategories`, `crm_status_config`, `crm_person_contact_policies`, `crm_send_attempts`, `crm_events`, `crm_identity_exceptions` |
| Master Inbox | `crm_leads`, `crm_messages`, `crm_email_drafts`, `crm_lead_ccs`, `crm_webhook_events` |
| Prospecting (removed; tables kept, unused) | `campaigns`, `targeted_domains`, `qualification_jobs`, `domains`, `clean_domains` |

`people.id` is the permanent identity shared by every campaign. `people` and
`companies` gain user-defined columns at runtime. Details and the rules for
changing the schema are in [database.md](database.md).

## Other parts

- **Formula sandbox.** Table formulas run in a QuickJS isolate
  (`src/lib/grid/runners/sandbox.ts`) with lodash, moment and formulajs loaded
  from `node_modules` at runtime (listed in `next.config.ts`
  `outputFileTracingIncludes` so the standalone build includes them).
- **Build output.** `next.config.ts` sets `output: "standalone"`; the Docker
  image runs `bun server.js` from that output.

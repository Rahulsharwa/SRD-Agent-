# PostgreSQL in AgentSDR: what it is used for, and why it matters

AgentSDR keeps **everything in one PostgreSQL database**. There is no Redis, no
separate queue service, no search engine and no secrets manager. PostgreSQL
does all of those jobs. The local database has 174 tables, 57 triggers, 247
CHECK constraints and 71 partial indexes. Drizzle ORM and the `postgres`
driver access it. PostgreSQL 16 or newer is required (docs/database.md).

Two consequences follow:

- If the database is down or full, **the whole product stops**: sign-in, sending, the CRM and every webhook.
- If the data is lost, it cannot be rebuilt from anywhere else. Even saved API keys and agent prompts live only here.

## Use cases

### 1. Accounts, organizations and sign-in

**Tables:** `users`, `sessions`, `accounts`, `verifications`, `organizations`,
`members`, `invitations`, `teams`, `team_members`, `api_keys`, `jwks`, `oauth_*`

**What it does**
- Better Auth stores every user, session, password hash, email verification and invitation here.
- It stores each organization with its roles: owner, admin and member.
- API keys for `/api/v1` are stored as SHA-256 hashes.
- The MCP server's OAuth clients, consents and tokens are stored here too, along with the JWT signing key, which is encrypted.

**Why it matters**
- Every request checks its session against this data.
- Disconnecting an AI assistant takes effect immediately because each MCP request re-reads its consent row.
- Losing these tables signs everyone out and breaks every integration that uses an API key.

### 2. Multi-tenancy: keeping organizations apart

**Tables:** every business table carries
`organization_id uuid NOT NULL REFERENCES organizations(id)`. `src/lib/tenancy/registry.ts`
classifies each table as scoped, inherited or global.

**What it does**
- Every query filters by organization (`inOrg(...)`).
- Unique constraints are per organization: email, domain, pipeline name and so on.
- Provider identities are global, so inbound webhooks can find their organization.

**Why it matters**
- This is what stops one customer from seeing another's leads, emails or conversations.
- The foreign keys and NOT NULL columns are the last line of defence if application code forgets a filter.
- `bun run db:check` verifies the contract against the live schema.

### 3. Integrations and encrypted credentials

**Tables:** `grid_providers`, `grid_provider_credentials`, `outreach_emailit_connections`,
`baserow_connections`, `baserow_credential_versions`, `social_accounts`, `channel_settings`

**What it does**
- Holds each organization's connections: Emailit, Google Workspace/Gmail, Unipile, R2, Cal.com, Calendly, Langfuse, OpenRouter, Baserow and Zernio.
- Keys are encrypted with `INTEGRATION_CREDENTIALS_KEY`.
- Also holds each organization's Sending rules (daily limits, send gaps, sending hours).

**Why it matters**
- There is deliberately **no env fallback** for integrations: if a credential is not in the database, the feature is off.
- The database and that key must always travel together.

### 4. The lead database

**Tables:** `people`, `companies`, `entity_columns`, `lead_identities`, `lead_lists`,
`lead_list_memberships`, `lead_duplicate_reviews`, `import_runs`, `import_chunks`, `lead_research`

**What it does**
- Stores every person and company, with custom fields in `jsonb` (`people.custom`) defined per organization in `entity_columns`.
- Holds identity keys for duplicate detection, lists, CSV/XLSX imports processed in chunks, and each person's research report.

**Why it matters**
- Every channel (email, LinkedIn, WhatsApp, calling, CRM) points at the same Person.
- Duplicate checks and suppression depend on one consistent record per identity.
- Enrollment takes per-person transaction locks, so two campaigns cannot both claim the same person at the same moment.

### 5. Email campaigns and sending: the most critical use

**Tables:** `outreach_campaigns`, `outreach_leads`, `outreach_mailboxes`,
`outreach_mailbox_queue`, `outreach_email_drafts`, `outreach_emails`,
`outreach_send_attempts`, `outreach_generation_jobs`, `outreach_campaign_revisions`,
`outreach_suppression_list`, `initial_outreach_*`

**What it does**
- Holds campaigns and their revisions, enrollments, each mailbox's daily queue, AI drafts and the step-0 research plan.
- Records every email sent, and every send attempt with its idempotency key and provider message id.
- Tracks the suppression (unsubscribe) list.

**Why it matters**
- **Never sending twice.**
  - A mailbox takes its turn with a compare-and-set on `next_email_time`.
  - Only one live draft can exist per lead and step (a unique partial index).
  - A send attempt is recorded **before** the provider call, and its state (accepted, uncertain, failed) after it.
  - An uncertain send is reconciled, never re-sent blind.
- **Never emailing someone who said stop.**
  - Unsubscribes, Do Not Contact and replies are rows here.
  - The sender re-reads them just before every provider call.
- **Approval and audit.**
  - The approved text's hash and the audit copy of the sent HTML are kept here.
  - A CHECK constraint makes sure the step-0 plan can never become an email.

### 6. Replies, inbox and CRM

**Tables:** `crm_records`, `crm_conversations`, `crm_conversation_messages`,
`crm_drafts`, `crm_classifications`, `crm_pipelines`, `crm_sequences*`,
`crm_sequence_runs`, `crm_meetings`, `crm_referrals`, `crm_tasks`, `crm_notes`,
`crm_knowledge_documents*`, `crm_events`, `crm_send_attempts`, `crm_*` (inbox)

**What it does**
- Holds every inbound reply on every channel and its AI classification.
- Holds pipeline stages, follow-up sequences and their next-due times, auto-send drafts, meetings, referrals and the knowledge documents the AI writes from.

**Why it matters**
- A reply that arrives is written in the **same transaction** that stops the person's outreach.
- Follow-ups are found by querying for due rows, so the database *is* the follow-up schedule.

### 7. LinkedIn and WhatsApp

**Tables:**
- **LinkedIn:** `LinkedInAccount`, `Campaign`, `CampaignAccount`, `Lead`, `Message`, `Connection`, `SearchBatch`, `SearchQuery`, `SearchResult`, `WebhookEvent`, `JobRun`, `JobLog`
- **WhatsApp:** `whatsapp_accounts`, `whatsapp_chats`, `whatsapp_messages`, `whatsapp_campaign*`, `station_message_jobs`

**What it does**
- Holds LinkedIn accounts, invitations, messages and the raw webhook ledger.
- Holds WhatsApp numbers, chats and messages, and campaign sends.

**Why it matters**
- The per-day limits (invitations, new chats) are counted from these rows.
- A `whatsapp_campaign_sends` row per lead and step is the claim that keeps a message from going out twice.
- A message row is stored *before* the send, so its echo is recognised.

### 8. Calling

**Tables:** `call_sessions`, `call_campaigns`, `call_campaign_contacts`,
`call_campaign_step_runs`, `calling_stations`, `call_messages`, `calling_proxies`

**What it does**
- Records every call: its upload token hash, recording location and outcome.
- Holds calling campaigns, stations and their step claims.

**Why it matters**
- A station's row lock guarantees one call at a time per number.
- Step-run rows (unique per lead and step) stop a step from repeating.

### 9. Background work: scheduler, queues and locks

**Tables:** `scheduled_job_runs`, `crm_jobs`, `grid_jobs`, `grid_cell_runs`,
`qualification_jobs`, `worker_heartbeats`, `monitoring_checks`, `recovery_holds`

**What it does**
- PostgreSQL replaces a job queue. Each scheduled job claims its time slot with a unique row in `scheduled_job_runs`. That is how the per-minute background pass on Vercel/Netlify avoids running twice.
- Workers claim jobs with `FOR UPDATE SKIP LOCKED` and advisory locks (`pg_advisory_xact_lock`).
- Workers write heartbeats to `worker_heartbeats`.

**Why it matters**
- Several app instances, or a rolling deploy, can run at once without doing the same work twice.
- No extra queue service is needed.

### 10. AI agents and usage

**Tables:** `agent_prompt_versions`, `agent_prompt_runs`, `agent_model_versions`,
`agent_workflow_versions`, `organization_profile_versions`, `api_usage_events`,
`api_usage_daily`

**What it does**
- Holds every prompt version and whether it is approved or published.
- Records fixture-test results (the publishing gate) and the approved organization profile.
- Records the cost and tokens of every model call, and holds the spending budgets.

**Why it matters**
- An agent cannot write emails unless a published version exists *in this database*.
- Every draft records which prompt version and research row it came from.
- Budgets that pause AI spending are enforced from these counts.

### 11. Lead Discovery, Tables (grid) and Baserow sync

**Tables:** `discovery_*`, `grid_workbooks`, `grid_tables`, `grid_columns`,
`grid_rows`, `grid_folders`, `baserow_*` (sync outbox, row map, conflicts, cursors)

**What it does**
- Holds discovery campaigns, executions, checkpoints and the leads they find.
- Holds the spreadsheet-like enrichment tables.
- Database **triggers** queue every change for Baserow in `baserow_sync_outbox`, in the same transaction as the change.

**Why it matters**
- Because the triggers write in the same transaction, a change cannot be saved without also being queued for Baserow (the "transactional outbox").
- Checkpoints let long discovery runs resume after a restart.

### 12. Analytics and tracking

**Tables:** `email_events`, `email_engagement`, `campaign_daily_metrics`,
`social_analytics_snapshots`

**What it does**
- Holds delivery, bounce and complaint events from the Emailit webhook, opens and clicks, daily campaign metrics, and social media analytics.

**Why it matters**
- Bounces and complaints feed suppression and sender health.
- The dashboards read these tables.

### 13. Social media

**Tables:** `social_settings`, `social_accounts`, `social_reviews`,
`social_dispatches`, `social_outbox`, `social_webhook_events`

**What it does**
- Holds post approvals, the publishing outbox and webhook events.

**Why it matters**
- The outbox makes sure an approved post is published once, and the record shows who approved it.

### 14. Meetings and scheduling

**Tables:** `meeting_proposals`, `crm_meetings`

**What it does**
- Holds proposed times, booking claims (written before the provider call) and confirmed bookings.

**Why it matters**
- The system only tells a prospect "Booked" after a verified row exists.

### 15. Audit, compliance and offboarding

**Tables:** `audit_events`, `crm_person_contact_policies`,
`outreach_suppression_list`, `tenant_deletion_jobs`, `tenant_deletion_resources`

**What it does**
- Holds who did what, and contact policies (Do Not Contact).
- Holds recipient permission evidence (consent statements on leads).
- Tracks the deletion of an organization's data.

**Why it matters**
- These rows are the proof of consent and opt-out handling that email law (CAN-SPAM, GDPR) expects. Losing them means you cannot show why someone was emailed, or that an opt-out was honoured.

### 16. Schema history

`scripts/*.ts|js` are one-shot migrations run by hand. `db/schema.sql` is the
generated current schema (CLAUDE.md, "`scripts/` is database migration history").
The database itself is the source of truth; Drizzle schemas are kept in sync by hand.

## PostgreSQL features the app depends on

| Feature | Used for |
| --- | --- |
| Transactions | A reply stops outreach atomically; enrollment checks plus inserts; sync outbox writes |
| Unique and **partial** indexes (71) | One live draft per lead and step; one claim per (lead, step); one job run per time slot |
| CHECK constraints (247) | Valid statuses; step 0 can never be an email |
| Row locks, `FOR UPDATE SKIP LOCKED` | Workers claiming jobs without colliding |
| Advisory locks | Per-person enrollment, imports, Baserow sync, scheduler |
| Triggers (57) | 28 queue changes for Baserow (sync outbox); the rest guard data: append-only history (CRM messages and events, campaign revisions, knowledge versions), published sequences that cannot change, a finished send attempt that cannot be reopened, cross-organization checks, and lead identity keys kept in step |
| `jsonb` | Custom lead fields, agent output, campaign intelligence, settings |
| Foreign keys and `NOT NULL organization_id` | Tenant isolation and referential integrity |
| TLS connections | `DATABASE_SSL` (on by default) |

Because of these features, the app needs **real PostgreSQL** (16+). MySQL,
SQLite, or a "Postgres-compatible" service without triggers, advisory locks or
`SKIP LOCKED` will not work.

## What this means for running it

- **Back it up daily, and test a restore.** Use the provider's point-in-time recovery, or a nightly `pg_dump -Fc`. Keep the backup **together with** `INTEGRATION_CREDENTIALS_KEY`, `BETTER_AUTH_SECRET` and `UNSUBSCRIBE_SECRET`: without them, a restored database's integrations and sessions cannot be read.
- **Connections are limited.**
  - `max_connections` is shared by every app instance.
  - On serverless hosting, use a pooled URL and `DB_POOL_MAX=2`.
  - The error "remaining connection slots are reserved" means the server is full, not that the code is broken.
- **Latency.** Put the database in the same region as the app.
- **Size.** Email bodies, message history, AI outputs, raw webhook ledgers and analytics grow every day. Watch storage on free tiers: Neon Free has 1 GB and Supabase Free has 500 MB.
- **Idle pausing.**
  - A database that suspends when idle (Neon) adds a delay on the first query after a pause.
  - One that *pauses* after a week of inactivity (Supabase Free) stops the product entirely until someone resumes it.
  - The per-minute background pass keeps a database awake. On a compute-hour budget, that uses the allowance continuously.
- **Never run the app against production from a laptop** without care. The local dev server, local OAuth tests and e2e scripts write real rows. The e2e scripts refuse non-local databases for this reason.

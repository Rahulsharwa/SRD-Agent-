# Cleanup plan: removing what AgentSDR does not use (for review)

Status: **done (22 Dec 2026).** Written from an audit of branch
`campaign-types-v2`; the decisions below were then made and carried out.

**Removed:** calling (AI and rep, stations, the recorder extension, the
call worker), LinkedIn, WhatsApp, Unipile and Cloudflare R2, domain
qualification, the Modules switch, Netlify (guide, config, the
`@netlify/database` package and the `NETLIFY_DB_URL` fallback), the
markdown files in §3, and the Tables "LinkedIn campaign" option.

**Kept:** Social media, Tables (grid, email campaigns only), Initial
Outreach and Imported Leads, MCP and the public API, the Vercel and VPS
deploy guides, and **every database table and its data** (the retired
tables' definitions live in `src/lib/retired/`; nothing writes to them).
The serverless check for Netlify in `src/lib/runtime/backgroundWork.ts`
stays as a safety guard against double sends.

What follows is the original plan, kept as the record.

## 1. What the audit found

### Size of each area (lines of TypeScript)

| Area | lib | API routes | Pages | Components | Other | Total |
| --- | --- | --- | --- | --- | --- | --- |
| **Calling** (calls, stations, rep dialer, AI calling) | 18,678 | ~1,840 (`calling`, `calls`, `call-recorder`, `call-worker`) | 138 | 10,924 (`calling`, `calls`) | `services/call-worker` 3,764 · `extensions/whatsapp-recorder` 8,028 | **~43,400** |
| **LinkedIn** | 5,855 | 2,587 | 962 | 8,446 | `src/jobs` 716 · `src/functions` 1,112 · `src/services` 612 | **~20,300** |
| **WhatsApp messaging** | 6,352 | 569 | 122 | 3,374 | — | **~10,400** |
| **Social media** (Zernio, n8n) | 3,652 | 378 | 125 | 1,832 | — | ~6,000 |
| **Tables (grid)** | 8,583 | 2,550 | 123 | 9,653 | — | ~20,900 |
| **Domain qualification** | 201 | — | — | — | (already slated for removal) | ~200 |

Removing calling, LinkedIn and WhatsApp alone takes out about **74,000
lines**, roughly a third of the application, plus a Chrome extension and a
separate worker service.

### They are already hidden, but not inert

`src/lib/modules/modules.ts` already hides LinkedIn and WhatsApp/Calling
(`DEFAULT_MODULES`: both off) for every organization unless they are turned
on. So users don't see them today. The code still:

- builds and ships;
- runs background engines (WhatsApp sender, AI calling engine, LinkedIn jobs) inside the background pass;
- keeps public webhook and worker routes open (`/api/webhooks/*`, `/api/call-recorder`, `/api/call-worker`);
- adds attack surface, test time and maintenance.

### The core is wired into them in 51 places

These core files import calling, LinkedIn or WhatsApp code. They must be
rewritten, not just left behind, or the build breaks:

| Core area | Files | What they use |
| --- | --- | --- |
| **CRM** (`src/lib/crm`) | 19 | channel sending (`send.ts`), conversations, draft sender, auto follow-ups, referrals, meetings, booking links, out-of-office, call history, phone-number helpers |
| Leads, imports | 6 | phone normalisation (`lib/calls/phone`), LinkedIn ids on people, campaign assignment |
| Scheduler, background pass | 5 | LinkedIn jobs and daily resets, `serializeError` helper |
| Settings, inbox, CRM UI | 11 | Call button, WhatsApp panel, calling instructions, recorder card |
| Analytics | 2 | LinkedIn and WhatsApp dashboards |
| Baserow sync, MCP, offboarding, root layout, new-campaign page | 6 | phone helper, call tools, recordings cleanup, dialer overlay |

Two shared helpers live inside the removed areas and must be **moved, not
deleted**:

- `src/lib/calls/phone*.ts`: phone normalisation. Leads, imports and the Baserow sync use it.
- `src/lib/linkedin/serializeError.ts`: used by the scheduler.

### Data

- **Local database:** every LinkedIn, WhatsApp and calling table is empty.
- **Production:** CLAUDE.md records 18,000+ LinkedIn rows. They must not be lost by accident.
- `grid_providers` / `grid_provider_credentials` (the "Tables" area) **also store every platform integration** (Emailit, Gmail, OpenRouter, Baserow…). The grid feature can go, but these two tables and `src/lib/platform/` must stay.

## 2. Decisions needed from you

| # | Area | Recommendation | Why |
| --- | --- | --- | --- |
| D1 | Calling (AI and rep, stations, recorder extension, call worker) | **Remove** | You named it. AI calling is already switched off |
| D2 | LinkedIn | **Remove** | You named it |
| D3 | WhatsApp messaging and campaigns | **Remove** | You named it |
| D4 | Unipile integration | **Remove** with D2 and D3 | Only LinkedIn and WhatsApp use it |
| D5 | Social media (Zernio, n8n approvals) | **Ask:** remove if you don't post from AgentSDR | Not part of the email workflow |
| D6 | Tables / grid (spreadsheet enrichment) | **Ask:** remove the feature, keep `grid_providers*` | Large; overlaps Lead Discovery and Baserow |
| D7 | Domain qualification (`campaigns`, `targeted_domains`, `APOLLO_API_KEY`) | **Remove** | Already "slated for removal" in CLAUDE.md, with no data |
| D8 | Initial Outreach composer, Imported Leads | **Ask** | Both use the V2 writers; keep them if you send one-off first emails |
| D9 | MCP server and public API (`/api/mcp`, `/api/v1`) | **Ask** | Keep them if other apps or Claude should drive AgentSDR |
| D10 | Database tables of removed features | **Keep in the database** for now; drop later with a backup (§4) | Dropping is irreversible |

**Kept for certain** (the use case):

- Emailit/Gmail email campaigns (V2 agents, Review & Launch, the scheduler);
- CRM and inbox (email channel);
- Lead Discovery;
- leads and imports;
- Baserow sync;
- meetings (Cal.com/Calendly);
- analytics (email);
- Agent Workflows;
- auth and multi-tenancy;
- settings for email and AI.

## 3. Markdown files to remove

These describe features that would no longer exist, or finished one-time work.

**Removed together with the features (D1–D4):**
- `docs/linkedin/` (3 files), `docs/whatsapp/` (3 files, including `calling.mdx`), `docs/whatsapp-campaigns/plan.md`
- `docs/integrations/unipile.mdx`, `docs/integrations/cloudflare-r2.mdx` (checked: only call recordings use R2)
- `services/call-worker/README.md`

**Finished, one-off work logs:**
- `docs/lead-discovery/stage-0-audit.md` … `stage-4-checkpoint.md` (5 files)
- `docs/design/people-migration-cutover-rollback-runbook.md`, `docs/design/pre-migration-remediation-plan.md` (the people migration is done)
- `docs/baserow-cloud/phase-15/` (a patch and README for retiring the VPS Baserow)
- `docs/deploy-netlify.md`, only if you deploy on Vercel instead (decide with D11 below)

**Depending on D5–D9:** `docs/social-media.md`, `docs/tables/` (3), `docs/maintainers/tables-e2e-checklist.md`, `docs/mcp.mdx`, `docs/api.mdx`.

**Kept and updated:**
- `CLAUDE.md`: remove the LinkedIn, WhatsApp, calling, recorder and Unipile sections, and the "Drizzle is the only ORM" LinkedIn notes.
- `README.md`, `docs/index.mdx`, `docs/how-it-works.mdx`, `docs/concepts.mdx`, `docs/configuration.md`, `docs/architecture.md`, `docs/database.md`, `.env.example`, `docs/docs.json` (navigation).

**Kept on purpose:**
- `docs/prisma-history/`: the only record of how the LinkedIn tables were built. Delete it only after those tables are dropped (D10).
- Untracked, never committed: the `AgentSDR_V2_Complete_Prompt_Package/` folder and the "Complete Implementation Instructions" document.

D11: which deploy guides do you keep? Vercel (`deploy-vercel.md`), Netlify, VPS: keep only the ones you will use.

## 4. Database policy

1. **Code removal does not touch the database.** Removed features' tables stay, unused. The app no longer reads or writes them.
2. Remove them from:
   - `src/lib/tenancy/registry.ts`;
   - `drizzle.config.ts` `OWNED_TABLES` (or the scope contract check fails);
   - the Baserow blueprints that mention them.
3. **Dropping the tables** is a later, separate step, only with your explicit go-ahead:
   1. Take a `pg_dump` of those tables.
   2. Run one migration script `scripts/drop-unused-channels.ts`, guarded with `IF EXISTS`, local first, then production.
   3. Then delete `docs/prisma-history/` and `src/lib/linkedin/schema.ts`.
4. Production keeps its LinkedIn data until that step.

## 5. Order of work (one local commit per step; gates before each)

1. **Move the shared helpers out:**
   - `lib/calls/phone*` → `lib/leads/phone*`;
   - `lib/linkedin/serializeError` → `lib/runtime/`;
   - update the imports.
2. **Cut the CRM down to email-only** (the biggest step):
   - In `send.ts`, `draftSender.ts`, `conversations.ts`, `queries.ts`, `outreachHistory.ts`, `autoFollowUps.ts`, `referrals.ts`, `meetings.ts`, `bookingLink.ts` and `outOfOffice.ts`, delete the LinkedIn, WhatsApp and call branches.
   - The channel type narrows to `email`.
   - Existing CRM rows on other channels become read-only history. They are not deleted.
3. **Background work:** remove the LinkedIn jobs, the WhatsApp engine and the AI-calling engine from:
   - `scheduler/jobs.ts`;
   - `dailyRollover.ts`;
   - `backgroundPass.ts`;
   - `instrumentation.ts`.
4. **UI:**
   - Remove the Call button, WhatsApp panel, calling settings, recorder card, dialer overlay (root layout), LinkedIn and WhatsApp settings pages.
   - Remove the modules toggle (LinkedIn/WhatsApp), and their analytics dashboards.
5. **Delete the feature code:**
   - `src/lib/{calls,whatsapp,linkedin}`;
   - `src/components/{calls,calling,whatsapp,linkedin}`;
   - `src/app/{calling,whatsapp,linkedin}`;
   - `src/app/api/{calling,calls,call-recorder,call-worker,whatsapp,linkedin}`;
   - the Unipile and LinkedIn webhook routes;
   - `src/jobs`, `src/functions`, `src/services`;
   - `services/call-worker`, `extensions/whatsapp-recorder`;
   - `/downloads/call-recorder`, and the `package:recorder` step in `bun run build`.
6. **Platform integrations:** remove Unipile, GoLogin and R2 (checked: only calling uses R2 and GoLogin) from `src/lib/platform/catalog.ts`.
7. **Then D5–D9 areas**, as decided, each in its own commit.
8. **Clean up the rest:**
   - `proxy.ts` public paths;
   - `.env.example` (`GEMINI_API_KEY`, `CALL_WORKER_SECRET`, `PAUSE_AI_CALLING`, `PAUSE_LINKEDIN_*`, `PAUSE_WHATSAPP_OUTBOUND`, `APOLLO_API_KEY`);
   - the `rules.ts` Sending rules for LinkedIn and WhatsApp;
   - the `package.json` scripts and dependencies only they used (Playwright, `@paralleldrive/cuid2` if unused, the Unipile SDK);
   - e2e scripts for removed features;
   - the markdown files in §3.
9. **Review:** run `/code-review` on the full diff, fix what it finds, and re-run the gates.

## 6. Verification (all must pass before any push)

- `npx tsc --noEmit`, `npx eslint`, `npm test` (the count drops as feature tests go; nothing may fail).
- `bun run db:check` (tenancy contract) and `bun run build` (production build).
- On a throwaway database copy:
  - `v2-campaign-live`, `emailit-launch`, `v2-send-states`, `v2-campaign-send`, `v2-reply-agent`;
  - the CRM e2e scripts, `discovery-execution`, `tenancy-isolation`.
- Manual run-through in the browser:
  - create an email campaign, Review & Launch, the CRM inbox, Lead Discovery, Baserow sync health;
  - check that no page links to a removed route;
  - check that headless Chrome shows no console errors.
- `grep` for leftovers: `linkedin|whatsapp|unipile|call_session|calling` in `src/` returns only data-history mentions you approve.

## 7. Risks

| Risk | Mitigation |
| --- | --- |
| A CRM path still expects a non-email channel and breaks on old rows | Old rows are shown read-only; tests seed one of each old channel |
| A removed helper was used somewhere `grep` missed (dynamic import) | `tsc` + full build + e2e catch static and dynamic imports; graphify `importers` as a second check |
| Production has LinkedIn data a user still wants | The database is not touched (§4); dropping needs a separate go-ahead and a dump |
| Deploying removes routes an external service still calls (Unipile webhooks) | Unregister the Unipile webhooks in Unipile before deploying |
| The change is huge to review | One commit per step, each passing the gates; `/code-review` at the end |

## 8. About the tools you asked for

- **`/code-review`** is built into Claude Code; there is nothing to install. It reviews the current diff for bugs and reports without editing (`--fix` applies the fixes). The plan runs it at step 9.
- **`/code-architecture-auditor`** is not an available skill here. This audit was done directly:
  - code size per area;
  - every import from the core into the removed areas;
  - database row counts;
  - the module switches;
  - the documentation inventory.

  If you want it as a reusable command, it can be added as a project skill in `.claude/skills/`.

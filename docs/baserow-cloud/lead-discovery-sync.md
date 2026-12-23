# Lead Discovery → Baserow: storage, pipeline and architecture

Everything Lead Discovery finds is saved to PostgreSQL first, the moment it is
found. The Baserow sync then copies it to Baserow Cloud within seconds,
with every row linked to the rows it belongs to. This document explains:

- where each piece of data lands;
- how it gets there;
- how to set it up, check it and repair it.

Related reading: `docs/baserow-cloud/plan.md` (the sync's design),
`docs/baserow-cloud/kuma-prompts.md` (every table and field, generated from the
blueprints).

---

## 1. Where the data lives in Baserow

All Lead Discovery data is in the **AgentSDR Leads & CRM** workspace, in the
**Leads CRM** database (blueprint `leads_crm`, version 3,
`src/lib/baserow/blueprints/leadsCrm.ts`).

| Baserow table | One row per | Written by | Direction |
|---|---|---|---|
| **Discovery Campaigns** | Lead Discovery campaign | AgentSDR | push (AgentSDR → Baserow) |
| **Discovered Leads** | person a discovery campaign found | AgentSDR | push |
| **Leads** | person (any source; discovered people have Lead Source = *Lead Discovery*) | both | both ways, by field owner |
| **Companies** | company | both | both ways |

### How the tables connect

```mermaid
erDiagram
  DISCOVERY_CAMPAIGNS ||--o{ DISCOVERED_LEADS : "Discovery Campaign"
  LEADS ||--o{ DISCOVERED_LEADS : "Lead"
  COMPANIES ||--o{ LEADS : "Company"
  LEAD_LISTS }o--o{ LEADS : "Lead Lists"
```

- **Discovered Leads → Lead** links to the person's row in **Leads**.
  Baserow shows the reverse link as *Discovered Leads* on the Leads row.
- **Discovered Leads → Discovery Campaign** links to the campaign that found
  the person. The reverse link on the campaign lists all its people.
- **Leads → Company** links to **Companies**.
- A person found by two campaigns has two Discovered Leads rows and one
  Leads row.

Links are written as AgentSDR ids and turned into Baserow row ids through
`baserow_row_map`. A link to a row that isn't in Baserow yet is filled in on
the next pass, about 30 seconds later.

### Field by field

**Discovery Campaigns** (from `discovery_campaigns`, the approved
`discovery_config_versions` revision, `discovery_leads` and
`discovery_executions`):

| Field | Source |
|---|---|
| Campaign | campaign name |
| Method | Keyword / Company / Profile |
| Description, Max Profiles, Revision | the campaign's current configuration revision |
| Keywords | one line per keyword: `Industry · Position · Country (· filters)`; companies and titles, or profile URLs, for the other methods |
| Approval | Draft / Awaiting approval / Approved |
| Discovery Status | the latest run's status (Queued, Running, Paused, Completed, Failed, Cancelled) |
| Enrichment / Research / Sync Status | the campaign's phase statuses |
| Pipeline Paused, Pipeline Note | the lead pipeline switch, and why it stopped (e.g. out of SignalHire credits) |
| Leads Found / Finished / Stopped | counts of its Discovered Leads by stage |
| Started At | the first run |

**Discovered Leads** (from `discovery_leads`, its SignalHire `enrichment`,
`email_checks`, the person's `lead_research`, and the keyword page that found
them):

The columns are ordered for reading, left to right: who the person is and
whether to contact them, their contacts, the current role, the last role,
career and background, how they were found, and the pipeline's bookkeeping
last. The SignalHire columns follow the n8n SignalHire structuring function
field for field.

| Group | Fields |
|---|---|
| Who, and whether to contact | Name, **Lead** (link), **Discovery Campaign** (link), Qualification Status, Stage, Job Title, Company, Location, Headline |
| Contacts | Outreach Email (the address outreach will use), Email 1, Email 2, Mobile 1, Mobile 2, Contact Status, Total Emails, Total Mobiles, LinkedIn URL |
| Profile | Experience Years, Short Summary (about 60 words), Key Expertise (top 5 skills), All Skills |
| Current job | Company Website, Company LinkedIn, Company Industry, Company Size, Company Staff Count, Current Job Since, Current Job Location, Current Job Summary |
| Last job | Last Job Title, Last Company, Last Company Website, Last Company LinkedIn, Last Company Industry, Last Job Location, Last Job Start, Last Job End, Last Job Summary |
| Career | Total Positions, Current Positions, Previous Positions, Experience History (numbered roles with company, period, location and summary), Education, Professional Summary (the full summary) |
| Research | Research Hook, Research Summary |
| How they were found | Keyword, Search Query (the exact search the page ran) |
| Pipeline | Email Checks (every address checked, with the verifier's answer), Enrich / Verify / Research / Sync Status, Stop Reason, Last Error |
| Source | SignalHire UID, Data Source, Source Status, SignalHire Credits Left, CRM Record ID |
| Times | Discovered At, Enriched At, Verified At, Researched At, Synced At |

**Qualification Status**, the n8n function's `contact_status`:

- **Ready**: exactly one current role, and at least one email.
- **Review**: no current role, or more than one. Check which company is real.
- **Missing contact**: one current role, but no email.

SignalHire's full response is also stored in `discovery_leads.enrichment.raw`,
so a later field can be filled again without spending credits. Leads enriched
before 21 Dec 2026 do not have it. They have no last job, short summary,
skills, position counts or qualification status until they are enriched again.

**Leads**, for discovered people: the usual fields (name, email, phone,
LinkedIn, job title, company, Lead Source = *Lead Discovery*, Do Not
Contact, Outreach Eligibility). These come from research and verification,
and AgentSDR fills them for every person who has them:

- Email Status
- Research Status, Research Summary, Researched At
- ICP Fit, ICP Reason
- Lead Temperature, Buying Intent, Intent Evidence
- Suggested Email Angle, Research Sources

**Companies**: the company AgentSDR created or matched for the person.

### What is deliberately not copied

The discovery engine's internal bookkeeping stays in PostgreSQL only:

- runs, batches, checkpoints and attributions (`discovery_executions`, `discovery_batches`, `discovery_checkpoints`, `discovery_attributions`);
- identity hashes (`discovery_identities`, `discovery_identity_keys`);
- strategist history and recommendations.

These are audit and deduplication records, not lead data. Their useful parts
do reach Baserow: which keyword and search found a person, and a run's status.

---

## 2. The pipeline: from search to Baserow

```mermaid
flowchart LR
  subgraph AgentSDR["AgentSDR (PostgreSQL is the source of truth)"]
    S[1 Discover<br/>keyword search page] -->|person saved immediately| P[(people<br/>companies)]
    S --> DL[(discovery_leads)]
    DL --> E[2 Enrich<br/>SignalHire]
    E --> V[3 Verify<br/>EmailVerify]
    V --> R[4 Research<br/>research agent → lead_research]
    R --> C[5 Sync<br/>CRM record]
    E & V & R & C -->|each step updates| DL
  end
  P & DL & R -.->|DB triggers, same transaction| O[(baserow_sync_outbox)]
  O -->|sync loop, every 15 s| B[(Baserow Cloud<br/>Leads CRM)]
```

1. **Discover.** Each keyword page's results are written straight to `people`
   (with their company) and to `discovery_leads` (stage `enrich`), in the same
   transaction as the search result.
2. **Enrich.** SignalHire adds the profile and contacts (`discovery_leads.enrichment`). The best email goes to `people.email`.
3. **Verify.** EmailVerify checks each address (`email_checks`). The first sendable one becomes the `outreach_email`.
4. **Research.** The research agent writes the person's report to `lead_research`, once per person, reused by every campaign.
5. **Sync.** A CRM record is created. If a CRM table is chosen in Settings → Tools, its row is written too (an older, optional path).

Every one of these writes is a database change, and **database triggers queue
the Baserow update in the same transaction**. Nothing depends on the
application remembering to call the sync, so a script or SQL edit reaches
Baserow too.

### The triggers (`scripts/add-baserow-discovery-sync.ts`)

| Table | Trigger | Effect |
|---|---|---|
| `people`, `companies` | `*_baserow_version`, `*_baserow_enqueue` (from `create-baserow-sync-tables.ts`) | queue the Leads / Companies row |
| `discovery_campaigns` | `discovery_campaigns_baserow_version`, `…_enqueue` | queue the Discovery Campaigns row |
| `discovery_leads` | `discovery_leads_baserow_version` | bumps `version` only when something Baserow shows changes (not on leases, retries or `updated_at`) |
| | `discovery_leads_baserow_enqueue` | queues the Discovered Leads row; a new lead or a stage change also refreshes its campaign (the counts); a verification change refreshes the person (Leads' Email Status) |
| `discovery_executions` | `discovery_executions_baserow_touch` | a run starting or changing status refreshes its campaign |
| `lead_research` | `lead_research_baserow_touch` | a new or changed report refreshes the person's Leads row |

### The sync loop

`src/lib/baserow/sync/` (design: `docs/baserow-cloud/plan.md` §3.2):

- **Outbox.** `baserow_sync_outbox` holds one row per (table, entity), with a desired version. Ten changes to one lead are one write.
- **Engine.** `engine.server.ts` claims due rows, loads the current values through the table's **adapter** (`adapters.server.ts`: `discoveryCampaignsAdapter`, `discoveredLeadsAdapter`, `leads`, …), and creates or updates the Baserow row. It records the mapping in `baserow_row_map`.
- **Failures.**
  - Rate limits and server errors are retried with backoff.
  - A lost answer is reconciled, never blindly resent.
  - Bad values go to `dead_letter`, and Sync health shows them.
- **Timing.** The loop ticks every 15 s (`BASEROW_SYNC_TICK_INTERVAL_MS`). Measured locally, a change reached Baserow in **about 9 s**.
- **Baserow → AgentSDR.** Discovery tables are push-only: an edit in Baserow is overwritten by AgentSDR's value, and a deleted row is recreated. Leads and Companies sync both ways by field owner. Ticking Do Not Contact in Baserow, for example, suppresses the person in AgentSDR.

Where the loop runs:

| Environment | Runs when |
|---|---|
| Production | always (`src/instrumentation.ts`), unless `PAUSE_BASEROW_SYNC` is set |
| Local dev server | `BASEROW_SYNC_LOCAL=true` in `.env.local` **and** `DATABASE_URL` is a local database |

Only workspaces with sync switched on take part (`baserow_workspaces.sync_enabled`; Settings → Baserow).

---

## 3. Setup, checks and repair

New environment, in order:

```sh
bun run scripts/create-baserow-sync-tables.ts      # outbox, row map, base triggers
bun run scripts/add-baserow-discovery-sync.ts      # discovery triggers and version columns
```

Then:

1. In **Settings → Baserow**, connect Baserow, assign the Leads CRM workspace, and run **Fix automatically**. It creates any missing table or field from the blueprint (here: Discovery Campaigns and Discovered Leads) and upgrades the workspace to version 3.
2. Switch **sync on** for the workspace. The first push sends every existing row.
3. For a local server, add `BASEROW_SYNC_LOCAL=true` to `.env.local` and restart `npx next dev`. The log says `[baserow/sync] running on this local server`.

Checks:

```sql
-- what is waiting or stuck, per table
SELECT t.key, o.status, count(*) FROM baserow_sync_outbox o
JOIN baserow_tables t ON t.id = o.table_id GROUP BY 1, 2;
```

- `synced` everywhere means Baserow matches PostgreSQL.
- `dead_letter` or `blocked` rows are shown with their reason in **Settings → Baserow → Sync health**.

To push a whole table again (after a field was deleted in Baserow, for example), use `requeueTable(tableId)` (`src/lib/baserow/sync/repair.server.ts`), which **Sync health → Re-send** also calls.

### Live IDs (this installation, 21 Dec 2026)

| Table | Baserow table id |
|---|---|
| Leads | 1379968 |
| Companies | 1379965 |
| Discovery Campaigns | 1397401 |
| Discovered Leads | 1397402 |

Workspace "AgentSDR Leads & CRM" #264988, database "Leads CRM" #891600.

### Known pipeline errors seen while setting this up

These are shown in the **Last Error** field of a Discovered Leads row. They
are not sync problems:

- `EmailVerify returned HTTP 402`: the EmailVerify account is out of credits. Verification waits until it is topped up.
- `The model … could not produce a valid research result`: the research step failed for that person. The lead still goes on to the CRM.

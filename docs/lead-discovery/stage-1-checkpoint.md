# Phase 3 Stage 1 checkpoint

Stage 0 was recorded in `cae040f` against baseline `5089992` with 1,702 tests passing.

## Foundation

- PostgreSQL stores workspace-scoped discovery campaigns, immutable configuration revisions and approvals. Approvals apply to a single reviewed revision. A new revision opens a draft and clears the active approval. Row locking and an expected revision reject stale edits and approvals.
- The existing integration management permission grants edits, review submissions and approval to workspace owners and admins. Workspace members can read their own workspace's campaigns.
- The four phase statuses are stored separately for discovery, enrichment, CRM synchronization and research. Approvals leave each status at `not_started`.
- Baserow owns linked business CRM data. PostgreSQL People is the operational identity and projection, and PostgreSQL CRM owns workflow state. The [Stage 0 audit](stage-0-audit.md) records the linkage and reconciliation rules. Stage 1 stores only campaign configuration.
- The existing saved searches and sample previews moved to `/lead-discovery/saved-searches`. The saved-search API and outreach audience-picker contract remain available.

## Database and API

`db/migrations/discovery-foundation.sql` adds `discovery_campaigns` and `discovery_config_versions`, workspace and same-workspace campaign foreign keys, approval consistency checks, an index for campaign lists and a trigger that protects revision content. Audit user references can clear when the referenced user is deleted. The fresh schema includes the same DDL. The upgrade runner is `scripts/add-discovery-foundation.ts`.

| Route | Operations |
| --- | --- |
| `/api/lead-discovery/campaigns` | GET paginated campaign list and approval totals. POST creates a draft. |
| `/api/lead-discovery/campaigns/[id]` | GET configuration, validation issues and recent history. PATCH saves a new revision, submits the current revision for review or approves the reviewed revision. |

The overview, list, method-specific editor and approval controls are under `src/app/lead-discovery` and `src/components/discovery`. The API routes and campaign service are under `src/app/api/lead-discovery/campaigns` and `src/lib/discovery`.

## Verified results

| Check | Result |
| --- | --- |
| Complete Bun regression suite | 1,702 passed, 0 failed, 191 test files |
| TypeScript | Passed |
| ESLint | 0 errors, 91 repository warnings. Changed files passed with zero warnings. |
| Organization-scope contract | Passed against the migrated local database |
| PostgreSQL migration | Applied on localhost. Fresh schema and a database initialized from the baseline schema passed repeat execution, including after fixture writes. |
| Discovery integration test | Six scenarios passed on both database paths. The test covers authentication, workspace scope and roles, all three methods, competing edits, immutable history, approval invalidation, and saved-search and audience-picker compatibility. |
| Internal browser | Local fixture campaigns for all three methods reached Approved. Keyword revision 2 persisted after reload. Verified the Saved searches page still rendered. |

Browser screenshots `discovery-campaigns.jpg` and `approved-keyword.jpg` accompany the checkpoint report. Three clearly named QA fixture campaigns remain in the local workspace for inspection.

The discovery integration test confirmed unchanged provider usage, queue, CRM record, enrollment and sent-email counts. Checkpoint testing used synthetic data and caused no external provider calls or outreach operations. Existing research changes remain in the working tree outside both checkpoints.

## Scope at handoff

Stage 1 is limited to configuration and approvals. Identity and budget reservations, paid discovery, AI execution, file revision binding, enrichment, Baserow synchronization and research handoff are future stages. Profile configuration accepts pasted URLs. The campaign detail displays the most recent 20 immutable revisions. Stage 2 is pending explicit approval.

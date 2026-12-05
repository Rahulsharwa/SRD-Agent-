# Phase 3 Stage 2 checkpoint

Stage 2 adds shared execution infrastructure to Stage 1 (`76797ec`). The only handler is a synthetic fixture adapter. Fixture executions leave the live discovery, enrichment, CRM synchronization and research statuses unchanged.

## Identity and attribution

All methods use one scoped reservation transaction. It normalizes professional profile URLs and identifiers, namespaces provider IDs, and only matches email as identity evidence when the intake authorizes business-email matching. It reuses the existing People identity lookup and advisory locks, checks CRM provider contacts and legacy inbox records, and enforces CRM contact policies and email suppression. Name and company are never merge keys.

A scoped identity and unique hashed aliases hold a single enrichment job reference. Existing People and CRM records, completed work, and pending reservations skip duplicate enrichment while each execution retains source attribution. A source event is unique within its execution. The execution connects it to the campaign, method and approved revision. No People or CRM record is written by the controller. Conflicting or insufficient evidence is queued for review as an excluded batch. An authorized operator can record a keep-excluded decision, preserving the original attribution and reviewer checkpoint.

The migration captures hashed identity keys on future People and legacy CRM deletions. It can also reject a linked identity that no longer resolves. Historical hard deletes without surviving evidence cannot be reconstructed. Baserow remains the authority for linked business CRM data. Sending restrictions and outreach enrollment remain outside discovery.

## Execution and budget

An execution references the exact immutable revision. A campaign-row lock and a partial unique index allow one active run. A repeated request key returns its original run. Batch positions run in order. The worker persists a lease, operation key, attempt counter, checkpoints and provider references. Existing PostgreSQL scheduler slots can dispatch the same worker on an explicitly enabled loopback QA database. In local development an authorized operator can advance each fixture batch from the campaign page.

- Claim and budget reservation commit together. A persisted submission marker distinguishes a recoverable unsubmitted lease from an operation that might already have run. An expired submitted lease uses the original operation key for reconciliation and never triggers a fresh submission by itself.
- Pause stops new claims. Resume continues from the earliest unfinished position. Cancellation releases unsubmitted holds and reconciles in-flight work before finishing. A confirmed zero-cost failure can retry with a new operation version. The retry names the observed failed attempt, so a stale action cannot requeue a newer failure. Settlement requires the current lease token and is idempotent against duplicate or stale outcomes.
- Budgets use integer USD microdollars and account for settled and held amounts across runs of the same campaign. Unknown estimates block claims. Unknown outcomes and above-reservation reported costs retain the hold for reconciliation. Unused holds are released once.
- The existing API Usage Ledger records fixture operation outcomes with simulated pricing metadata. Billable cost fields remain empty so fixture amounts never count as real workspace spend.

## Database and API

The additive migration `db/migrations/discovery-execution.sql` and fresh schema add these tables:

| Table | Responsibility |
| --- | --- |
| `discovery_executions` | Scoped run, request key, approved revision and budget cap |
| `discovery_batches` | Ordered work, lease, outcome and cost accounting |
| `discovery_identities` and `discovery_identity_keys` | Shared reservation, workspace-local aliases and deletion evidence |
| `discovery_attributions` | Idempotent source provenance |
| `discovery_checkpoints` | Operator actions and durable worker checkpoints |

On an existing Stage 1 install, apply the migration using `bun --env-file=.env.local scripts/add-discovery-execution.ts`. The runner uses a transaction and advisory lock. The schema adds workspace and composite ownership foreign keys, request and source uniqueness, and state and monetary checks.

`GET /api/lead-discovery/campaigns/[id]/execution` returns execution, batch, budget and checkpoint history. Supply `executionId` to view a historical run. The same route accepts `POST` actions `start`, `pause`, `resume`, `cancel`, `retry`, `advance`, and `review_identity`. Mutations require a same-origin request and the workspace integration-management permission. Fixture controls require `DISCOVERY_FIXTURES=true` and a loopback development environment or explicitly scoped QA database.

## Verification

- Complete Bun regression suite passed with 1,702 tests across 191 files. The Stage 1 integration suite passed its six checks against the upgraded database, including saved-search and audience-picker compatibility.
- Seven Stage 2 integration scenarios passed on both fresh and upgraded PostgreSQL. Coverage includes concurrent starts, reservations, cross-method deduplication, permissions, conflicting identities and audited review, deletion, suppression, budget holds, stale retries, restart and lease recovery, uncertain outcomes, cancellation, duplicate settlement, and scheduler dispatch.
- The local migration and organization-scope contract passed. Repeat migration runs preserved existing batch rows on both fixture database paths.
- The wider localhost tenancy audit found no isolation failures across 144 reads, 2 writes, 89 pages and 3 public API calls. The unconfigured Cloud Calling endpoint returned its expected 503 because the fixture environment had no worker secret.
- Internal-browser verification used a separate localhost QA database. It confirmed start, pause, resume, sequential progress, duplicate skip, budget settlement, cancellation, persisted history and review of conflicting identity evidence. The screenshots are attached to the checkpoint report.
- TypeScript, Git diff checks and changed-file lint passed. Repository lint had zero errors and 91 existing warnings.
- The fixtures produced no external provider calls, outreach enrollments, sends or real CRM writes. The unrelated local research changes remained outside the checkpoint. Nothing was pushed to GitHub.

## Remaining boundaries

Stage 3, live provider adapters, provider webhooks, real charges, live discovery, enrichment and Baserow synchronization are outside this checkpoint. Reported costs above a reservation stay unresolved until authoritative reconciliation. The identity review action records exclusion without editing People or CRM. The monitor displays up to 20 executions, 100 batches and 30 checkpoints per selected run.

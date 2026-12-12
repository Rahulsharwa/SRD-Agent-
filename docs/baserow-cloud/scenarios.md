# The 30 scenarios, and what proves each

Phase 13 of [plan.md](plan.md): each scenario of §12, the script and check
that prove it, and what is not proven. Every script runs against a local,
disposable database (they refuse anything else) with a fake Baserow; nothing
reaches a live service and nothing is sent.

Run all of them, one after another:

```sh
DATABASE_URL=postgres://…@127.0.0.1:5432/<disposable> \
  bun run --conditions=react-server scripts/e2e/run-scenarios.ts [--skip-load]
```

The tenancy isolation test (`scripts/e2e/tenancy-isolation.ts`) needs a
running server on a copy of the database; see CLAUDE.md. It is the proof of
#13 at the HTTP level, and every script below also checks that a second
organization sees, changes and counts nothing of the first.

| # | Scenario | Proven by | Notes |
|---|---|---|---|
| 1 | Baserow down | `baserow-limits.ts` "Circuit breaker", "Suppression freshness"; `failure-scenarios.ts` #26 | the circuit opens, rows wait without spending attempts, email pauses when Suppressions is stale |
| 2 | Rate limits | `baserow-limits.ts` "Quota group semaphore", Retry-After | |
| 3 | Send timeout | `send-safety.ts` "Attempts and fencing", "Emailit reconcile", "A person decides" | |
| 4 | Several servers | `baserow-sync.ts` leases and stale writes; `send-safety.ts` fencing; `load-import.ts` two import workers | |
| 5 | Row limit | `analytics.ts` "the row limit" | creates wait, updates continue |
| 6 | Field / table changed | `baserow-schema-migrations.ts`; `baserow-structure.ts` renamed field by id | |
| 7 | Kuma builds it differently | `baserow-structure.ts` "Fix automatically" | |
| 8 | Password / 2FA change | `failure-scenarios.ts` #8 | a refused sign-in **blocks** the row (`auth_failed`); rotating the credentials, or a check that works, releases it. Before Phase 13 a refused sign-in was a 400 and dead-lettered the row after one try. 2FA is not modelled by the fake. |
| 9 | Key leak | secrets checks in `baserow-sync.ts`, `baserow-connections.ts`, `baserow-structure.ts`, `failure-scenarios.ts`; rotation history in `baserow-connections.ts` | |
| 10 | Edits mid-campaign | `campaign-revisions.ts`; `suppression-scopes.ts` | |
| 11 | Duplicates | `suppression-scopes.ts` identities and reviews; `imports-lists.ts` duplicates | |
| 12 | Big imports | `imports-lists.ts` (1,200 rows, replayed chunk); `load-import.ts` (10,000 rows) | |
| 13 | Many customers | `tenancy-isolation.ts`; `send-safety.ts` tenant fairness; organization B checks in every script; `load-import.ts` concurrent imports | |
| 14 | Customer deletion | `recovery-offboarding.ts` "Deleting an organization" | |
| 15 | Blueprint upgrade | `baserow-schema-migrations.ts` "A new blueprint version" | |
| 16 | Self-hosted Baserow | `failure-scenarios.ts` #16; allowed origins in `baserow-connections.ts` | moving a workspace to another connection is refused while it syncs; the move forgets the old instance's ids, row map, webhook, cursors and queue, and switching sync on fills the new workspace from PostgreSQL. Data already in the old Baserow (Baserow-owned fields) is not copied: PostgreSQL is what fills it. |
| 17 | Data location | — | documentation only (plan §12); there is no customer-facing disclosure page yet |
| 18 | PostgreSQL down | `failure-scenarios.ts` #18 (`postgres-down-probe.ts`) | sync, inbound events, email scheduler, Emailit and deletion workers fail fast with no network call and no send. Standby and failover are infrastructure, not tested here. |
| 19 | Restored from an older backup | `recovery-offboarding.ts` "The recovery run"; `scripts/restore-drill.ts` (a real dump and restore) | |
| 20 | Two workers, one Baserow row | `baserow-sync.ts` "Lost answers, leases and stale writes" | |
| 21 | Older webhook after newer | `failure-scenarios.ts` #21 | |
| 22 | Lead deleted mid-outreach | `failure-scenarios.ts` #22 | differs from the plan's answer: a person with a campaign enrollment **cannot** be deleted (`deleteLeadRecord` answers `linked`), so there is nothing to tombstone. Stopping them is Do Not Contact or a campaign stop. |
| 23 | Prompt changes mid-campaign | `campaign-revisions.ts` (prompt versions on drafts) | |
| 24 | Encryption key lost | `failure-scenarios.ts` #24 | credentials read as unreadable, the connection says "Enter them again", nothing is sent with them; with the key back a check releases the queue. The key's separate backup is an operations rule (`recovery.md`). |
| 25 | One customer floods workers | `send-safety.ts` "Tenant fairness" | |
| 26 | Baserow down for a week | `failure-scenarios.ts` #26; `baserow-limits.ts` circuit | 200 edits leave one outbox row per record; the open circuit spends no attempts; after the cooldown the probe closes it and everything converges. The backlog alert is in `baserow-limits.ts` monitoring. |
| 27 | Customer edits AgentSDR ID | `failure-scenarios.ts` #27; `baserow-sync.ts` AgentSDR-owned fields | nobody's record is changed through the edited row, and the row gets its ID back |
| 28 | Same lead in two simultaneous imports | `imports-lists.ts` "two imports racing"; `load-import.ts` the same 10,000 rows again | |
| 29 | Email changed after a send timeout | `send-safety.ts` "#29" | the frozen recipient is kept; a changed address fails "still permitted", so nothing goes to either address and a person decides |
| 30 | Disconnect during pending sync | `failure-scenarios.ts` #30 | sync is switched off (webhooks removed while the credentials still work), queued pushes are deleted and counted in the answer and on the page, a late tick writes nothing |

## Measured (local, Docker PostgreSQL, Apple silicon)

- 10,000-row import, two workers, beside another organization's 300-row
  import: ~50 s (~200 rows/s), every row once, list membership complete.
  The same file again: ~45 s, nothing created.
- The whole set (`run-scenarios.ts`): about 3 minutes, most of it the two
  imports.

## Not proven here

- Against a live Baserow workspace. Everything runs on the fake
  (`scripts/e2e/fakeBaserow.ts`), which follows Baserow's API as used, not
  every behaviour (2FA, real rate limits, real webhook delivery timing).
- #17 (a disclosure, not behaviour) and #18's failover (infrastructure).

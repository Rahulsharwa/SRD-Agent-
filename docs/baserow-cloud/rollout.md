# Production rollout (Phase 14)

How to take the Baserow Cloud work (Phases 1–13) to production: one
organization first, a week of watching, then the rest. The tooling was
prepared and rehearsed on a local copy (see the end of this file); **the
production steps are run by an operator**, nothing here runs by itself.

Tools:

- `scripts/baserow-rollout.ts`: the migrations in order. A dry run by
  default; `--apply` runs them; any non-local database also needs
  `--confirm-host <host>`.
- `scripts/baserow-rollout-preflight.ts`: read-only (its session cannot
  write). Platform readiness, then a verdict per organization. Add
  `--org <id>` to check one organization; the exit code is 1 when it is not ready.
- From earlier phases: `scripts/backup-database.ts`, `scripts/restore-drill.ts`,
  `scripts/check-organization-scope.ts --contract`, `scripts/check-foreign-keys.ts`,
  Settings → Baserow (Sync health), Settings → Monitoring.

Do not run the migration scripts one by one in the order they were written.
Phase 1's script registers existing connections using today's code, which
needs the later phases' columns. Run on a database without them, it fails.
The runner creates Phase 1's tables first and registers at the end.

## 1. Before the day

1. Locally: `npx tsc --noEmit`, `npm test`, and
   `scripts/e2e/run-scenarios.ts` on a disposable database, all green.
2. Choose the pilot organization: an active one whose owner will look at
   Baserow daily, with a Baserow Cloud account ready.
3. Make sure the copy of `INTEGRATION_CREDENTIALS_KEY` kept away from the
   server is current (recovery.md): without it every connection must be
   re-entered.

## 2. Backup and dry run (production, read-only)

```sh
BACKUP_DIR=… DATABASE_URL=<production> bun run --conditions=react-server scripts/backup-database.ts
DATABASE_URL=<production> bun run --conditions=react-server scripts/restore-drill.ts   # restores the backup into a scratch database
DATABASE_URL=<production> bun run --conditions=react-server scripts/baserow-rollout.ts  # dry run: which migrations exist
DATABASE_URL=<production> bun run --conditions=react-server scripts/check-foreign-keys.ts
```

If the foreign-key check finds orphans, stop. A backup with orphans cannot
be restored (Phase 12 hit this). Remove them first.

## 3. Migrate, then deploy

Migrate before deploying. Every change is additive: new tables, plus new
columns that are nullable or have a default. The running code therefore
keeps working on the new schema in the minutes between the two steps, and a
redeploy of the old code works on it too.

```sh
DATABASE_URL=<production> bun run --conditions=react-server scripts/baserow-rollout.ts --apply --confirm-host <host>
DATABASE_URL=<production> bun run --conditions=react-server scripts/check-organization-scope.ts --contract
DATABASE_URL=<production> bun run --conditions=react-server scripts/baserow-rollout-preflight.ts
```

The migrations backfill identities, campaign revision 1, and email
engagement. Locally they took about 1 s; production takes longer with more
rows. Each runs in one transaction, so a failure leaves its phase untouched
and stops the runner.

For the first deploy, set `PAUSE_BASEROW_SYNC=true` and
`PAUSE_TENANT_DELETION=true`. Sync does nothing for a workspace that is
switched off, so this is belt and braces. Leave every sending flag as it is.
Then push `main` and deploy.

After the deploy, run the preflight again: every worker should be beating
and no monitoring check should be critical.

## 4. The pilot organization

In the pilot organization, under Settings → Baserow:

1. Add the Baserow connection, or use "Connect every workspace" with Social
   Media's sign-in. Assign the Leads & CRM workspace.
2. Run the structure check, then Fix automatically until it says ok.
3. `scripts/baserow-rollout-preflight.ts --org <id>` must say
   **READY to switch sync on**. It also states how many people will be
   queued (one outbox row each).
4. Remove `PAUSE_BASEROW_SYNC` (redeploy or restart), then switch sync on
   for Leads & CRM.

The first push is the whole table, paced by the quota group (8 at once by
default). Watch Sync health until the queue drains.

**What changes for the pilot the moment sync is on:** the Suppressions
freshness rule becomes live. If Suppressions has not been reconciled from
Baserow recently, the organization's email pauses (Phase 8). This protects
unsubscribes; it is not a bug.

## 5. The week of watching

Check daily, with `--org <id>` for the pilot:

| Look at | Healthy |
|---|---|
| Preflight verdict | "sync ON, healthy" |
| Sync health | no dead letters; nothing blocked; open conflicts read and answered |
| Queue | drains; oldest under an hour after the first day |
| Settings → Monitoring | no critical check; freshness ok |
| Sends | daily sends in line with the week before (Analytics); no duplicate-send alert; nothing stuck; uncertain sends answered |
| Baserow | the people the owner sees are the people in AgentSDR; their edits come back |

The week passes when every day was healthy and nothing needed a code fix.
After a fix, restart the week.

## 6. The rest

Take the other organizations one at a time, or a few a day, each through
step 4. The preflight without `--org` lists which are ready and which are on.

## 7. Rollback, smallest first

1. **One organization:** switch its sync off in Settings → Baserow. This
   removes the webhooks and stops queueing and taking events. PostgreSQL
   is untouched, and what is already in Baserow stays there.
2. **Every organization:** set `PAUSE_BASEROW_SYNC=true`.
3. **The code:** redeploy the previous release. The schema is additive, so
   it runs on it.
4. **The schema (last resort):** run
   `scripts/baserow-rollout.ts --rollback --apply --confirm-host <host>`. It
   drops every table and column these phases added, together with their
   data: lists, imports' progress, analytics, revisions, send attempts,
   identities, the sync's state and the deletion ledger. Restoring the
   backup is the other way out (recovery.md), and it loses everything since
   the backup.

## Not part of this

- Copying local table 844 ("SDR", 16 leads) into Baserow Cloud
  (`scripts/copy-local-baserow-table-844.ts`) is a separate decision.
- Retiring the local Baserow is Phase 15, after this is stable.

## Rehearsed locally (13 Dec 2026)

On a copy of the local database (`agentsdr_rollout`, dropped afterwards):

1. `--rollback --apply`: every phase dropped. The preflight then reported
   all 11 migrations missing.
2. `--apply`: all phases plus the registration in about 1 s. A second
   `--apply` changed nothing.
3. The resulting schema was compared with the original by columns,
   constraints, indexes, triggers and functions: 5,121 items, no
   difference.
4. Preflight: contract and foreign keys hold, no hold. One organization's
   verdict was correctly "not ready", because its structure check reported
   missing fields.
5. `run-scenarios.ts --skip-load` on the rehearsed database: 12 of 12
   scripts and 196 checks passed.
6. A non-local DATABASE_URL without `--confirm-host` is refused.

The first forward run found the Phase 1 ordering problem described above;
the runner now handles it.

What was not rehearsed: a real production-sized database (timings scale with
rows), the deploy itself, and Baserow Cloud (the fake only).

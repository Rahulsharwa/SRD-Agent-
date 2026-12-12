# Recovery and offboarding runbook

Plan §8 (PostgreSQL recovery) and §3.9 (offboarding) in operational terms.
PostgreSQL holds everything that executes, so everything below protects it, or
keeps a restored copy from acting on a past it has forgotten.

## 1. What protects the database

| Layer | Target | Who runs it |
|---|---|---|
| Point-in-time recovery (WAL archiving) | RPO ≤ 5 min | the database host |
| Standby / managed failover | RTO ≤ 60 min | the database host |
| Encrypted logical backup | daily, kept 30 days | `scripts/backup-database.ts` (cron) |
| Restore drill | monthly | `scripts/restore-drill.ts` |
| Deletion ledger | every completed organization deletion | the app (`TENANT_DELETION_LEDGER`) |

**PITR and the standby belong to the host, not this repository.** On a managed
PostgreSQL (RDS, Cloud SQL, Neon, Supabase…), turn on point-in-time recovery
with at least 7 days of WAL and a standby or high-availability replica in
another zone. Self-hosted: `wal_level = replica`, `archive_mode = on`, an
`archive_command` (or WAL-G / pgBackRest) shipping WAL to object storage at
least every 5 minutes (`archive_timeout = 300`), a streaming replica, and a
base backup weekly. The app watches archiving: Settings → Monitoring shows
"WAL archiving" from `pg_stat_archiver`.

## 2. Keys, kept apart

These never live with the database or its backups:

- `INTEGRATION_CREDENTIALS_KEY`: without it no stored credential decrypts.
- `BETTER_AUTH_SECRET`: sessions, and the encrypted JWT signing key in `jwks`.
- `BACKUP_ENCRYPTION_KEY`: 32 bytes, base64 (`openssl rand -base64 32`). It
  must differ from the two above; the backup script refuses a reused secret.

Keep all three in the secret manager with access separate from the database
host, plus an offline copy (two people, sealed). Losing the backup key loses
every backup; losing the integration key means every organization must
reconnect its integrations after a restore.

## 3. Daily backup

```sh
DATABASE_URL=… BACKUP_ENCRYPTION_KEY=… BACKUP_DIR=/srv/backups/agentsdr \
  bun run scripts/backup-database.ts
```

- `pg_dump --format=custom`, AES-256-GCM as it streams. Written as
  `agentsdr-<time>.dump.enc` with a `.json` beside it (sha256, size, time,
  database name; no URL, no credentials), mode 0600.
- The connection goes to `pg_dump` through libpq env vars, so the password is
  never in a process list. `PG_DUMP` names the client if `pg_dump` on PATH is
  not the server's major version or newer.
- Backups older than `BACKUP_RETENTION_DAYS` (30) are pruned from `BACKUP_DIR`.
  Copy the directory off the host (object storage with its own 30-day
  lifecycle rule and versioning); a backup on the database's own disk is not a
  backup.

## 4. Monthly restore drill

```sh
createdb agentsdr_drill   # empty, disposable, never the live database
DATABASE_URL=<live> RESTORE_DATABASE_URL=<…/agentsdr_drill> BACKUP_ENCRYPTION_KEY=… \
  TENANT_DELETION_LEDGER=<the ledger> \
  bun run --conditions=react-server scripts/restore-drill.ts --file <backup.dump.enc>
```

The drill checks the sha256, decrypts as it streams (GCM authenticates every
byte), restores, places a recovery hold in the copy, replays the deletion
ledger and fails if a deleted organization remains, runs the tenancy contract
check, and prints row counts. Then run the e2e scripts with
`DATABASE_URL=<the copy>` and drop it. Record the date, backup file and result.

If `pg_restore` fails adding a foreign key, the source holds rows that violate
it (written with FK enforcement off). `bun run --conditions=react-server
scripts/check-foreign-keys.ts` names the constraint and count. The drill on
12 Dec 2026 found 275 such rows in the disposable test database, left by
older e2e cleanups that use `session_replication_role = replica`; the local
development database had none.

## 5. Restoring production

Whether it was PITR or a backup, the restored database has forgotten
everything after the restore point; the providers and Baserow have not. Do
these in order and do not skip the hold.

1. **Stop the app** (or set `RECOVERY_HOLD=true` in its env before it starts:
   the hold then applies before the database can even be read).
2. Restore (host PITR to a time, or `pg_restore` of the latest backup).
3. **Open the hold** against the restored database:
   `bun run --conditions=react-server scripts/recover-after-restore.ts --hold --since <restore point>`.
   From now nothing is sent, published, called or synced to Baserow: every
   in-process loop pauses, and every provider send (Gmail, Emailit, Unipile
   LinkedIn and WhatsApp, calling-station messages and calls, Zernio) refuses at
   the call itself, including manual sends, the public API and AI assistants.
4. **Replay deletions**: `… recover-after-restore.ts --deleted-orgs <ledger> --apply`
   deletes again any organization deleted after the restore point.
5. Start the app (the hold still holds; `RECOVERY_HOLD` can be removed now).
6. **Dry run**: `… recover-after-restore.ts` prints, per organization, what it
   would record, settle, hold for review and re-suppress.
7. **Apply**: `… recover-after-restore.ts --apply`. It reconciles Gmail and
   Emailit mail sent since the restore point into `outreach_emails` (a lost
   campaign send is recorded and its lead moves on, so nothing is sent twice;
   an address enrolled in more than one campaign is held for a person), re-applies
   bounces, complaints and unsubscribes, reads Baserow Suppressions and Do Not
   Contact back (adds only), and **releases the hold** when nothing blocked. If
   something did (a mailbox or table it could not read, a listing cut short),
   the hold stays (exit 2) and the report says why; fix it and run again, or
   `--release-anyway` once a person decided.
8. Watch Settings → Monitoring and Sync health for a day.

What the recovery run does not do (decide by hand):

- Gmail mail without AgentSDR's send header (CRM replies, mail typed in
  Gmail) cannot be placed; those people's automatic CRM follow-ups are taken
  back to Action required instead.
- LinkedIn and WhatsApp messages sent after the restore point are not
  reconciled; their campaigns may repeat a step. Pause them before releasing
  if the gap is long.
- Gmail inbound catches up by its history cursor only within Gmail's history
  retention (about a week).
- A suppression cleared in Baserow after the restore point stays (the safe
  side).

## 6. Deleting an organization

An owner deletes from `POST /api/organization/deletion`
(`{ confirmName, deleteBaserowWorkspaces }`; the organization's exact name).
The organization that runs the instance cannot be deleted. From the moment
of the request the organization is closed to everyone: sign-in context, API
keys, AI assistants and every outbound send refuse it.

The platform job `tenant-deletion` (every 2 min, production, `PAUSE_TENANT_DELETION`)
then works through the steps of §3.9, each idempotent and resumable:

1. stop execution: campaigns (email, WhatsApp, LinkedIn, calling), calling
   numbers, Baserow sync, automatic CRM sends;
2. cancel queued work (imports, generation, station messages, pending calls,
   social dispatches, CRM jobs, inbound events);
3. fence claimed work and wait for it (up to 10 min);
4. stop synchronization;
5. inventory what is outside PostgreSQL;
6. delete it: Baserow workspaces only when the owner authorized it (password
   connection), otherwise disconnected; our Baserow and Unipile webhooks; call
   recordings and browser profiles in R2;
7. verify each is gone;
8. revoke credentials (stored provider secrets, Emailit keys, API keys,
   AI-assistant tokens and consents);
9. delete PostgreSQL rows, children first (the order comes from the database's
   own foreign keys; enforcement stays on), and users in no other
   organization; every table is checked empty;
10. caches expire within 60 s;
11. record evidence (counts, ids, times; no personal data) on the job row,
    which outlives the organization, and append a line to the ledger.

Five failures in a row stop the job as `failed` with the error kept; nothing
is undone. `scripts/run-tenant-deletion.ts --list | --run [--job <id>] |
--cancel <id>` (cancel only before step 6).

**The ledger** (`TENANT_DELETION_LEDGER`, a JSONL file) must live outside the
database and its backups (durable storage, backed up separately). Without it
a restore would bring a deleted organization back. Backups taken before a
deletion age out with the 30-day retention.

Data held in the customer's own accounts (their Gmail and Emailit mailboxes,
their Langfuse project, their Zernio profiles, a Baserow workspace they did
not authorize us to delete) stays theirs; only our stored access is removed.

## 7. Proof

- `scripts/e2e/recovery-offboarding.ts` (19 checks, disposable database, fake
  Gmail / Emailit / Baserow): the hold, the recovery run (dry run, record,
  settle, ambiguous, Emailit bounce, Baserow read-back, idempotent re-run,
  release), the deletion (closing, waiting, resume after failure, order,
  authorized workspace delete, revocation, every row gone, shared user kept,
  evidence without personal data, ledger replay), organization B untouched.
- `src/lib/migration/recoveryHold.test.ts`, `src/lib/offboarding/ledger.test.ts`.
- A full local drill on 12 Dec 2026: backup, restore, hold, ledger replay
  removing an organization deleted after the backup, contract check.

# The database image: PostgreSQL 17 with pgBackRest

Used on the OCI database VM (`docker-compose.oci-db.yml`,
`docs/deploy-oci.md` §4 and §8). It is the official `postgres:17` image
plus [pgBackRest](https://pgbackrest.org), which:

- **archives every WAL segment** to OCI Object Storage (its S3-compatible
  API) as it fills, and at least every 15 minutes (`archive_timeout`), so at
  most 15 minutes of writes are ever at risk;
- takes a **full backup weekly** and a **differential daily**
  (`scripts/oci/systemd/`), keeping two full backups and their WAL: two to
  three weeks in which the database can be recovered to any second;
- **encrypts** everything (aes-256-cbc, `PGBACKREST_REPO1_CIPHER_PASS`) and
  compresses it (zstd) before it leaves the VM.

Every backup and restore drill is recorded in the `database_backups` table.
Settings → Monitoring shows **Database backup** (warning after 26 h, critical
after 50 h or when the last attempt failed) and **Restore drill** (the last
weekly drill must have passed, within 8 days).

**Keep a copy of the cipher passphrase outside OCI** (a password manager).
Without it the backups cannot be read, and Vault lives in the same tenancy.

## Settings

All in `/run/agentsdr/app.env` (from `app.config` and Vault, via
`fetch-secrets.sh`):

| Variable | Example | From |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | | Vault |
| `PGBACKREST_REPO1_S3_ENDPOINT` | `<namespace>.compat.objectstorage.ap-mumbai-1.oraclecloud.com` | app.config |
| `PGBACKREST_REPO1_S3_REGION` | `ap-mumbai-1` | app.config |
| `PGBACKREST_REPO1_S3_BUCKET` | `agentsdr-backups` | app.config |
| `PGBACKREST_REPO1_S3_KEY`, `PGBACKREST_REPO1_S3_KEY_SECRET` | a customer secret key | Vault |
| `PGBACKREST_REPO1_CIPHER_PASS` | `openssl rand -base64 48` | Vault |

`<namespace>` is the tenancy's Object Storage namespace (Console → Tenancy
details). The bucket is private, Standard tier, with versioning off.

## Commands

All from `/opt/agentsdr` on the database VM, with
`C="docker compose -f docker-compose.oci-db.yml"`.

| What | Command |
| --- | --- |
| First start, once | `$C up -d --build`, then `$C exec -u postgres db pgbackrest-init` |
| A backup now | `sudo ./db-backup.sh full` (or `diff`) |
| What is in the repository | `$C exec -u postgres db pgbackrest --stanza=agentsdr info` |
| Restore drill | `sudo ./restore-drill.sh ["2026-12-20 03:00:00+00"]` |
| Scheduled backups | `sudo cp systemd/* /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now agentsdr-backup-full.timer agentsdr-backup-diff.timer` |

## Recover

To the end of the archived WAL (`latest`, after losing the server or its
disk) or to a point in time T (after a bad change at T; give a time just
before it, with its zone):

1. Stop the app (on the app VM: `docker compose -f docker-compose.oci.yml stop`),
   so nothing writes during recovery.
2. Stop the database and set its data directory aside. Never delete it
   until the recovered database is checked:
   ```sh
   $C stop db
   sudo mv /srv/pgdata/data /srv/pgdata/data.before-restore-$(date -u +%Y%m%dT%H%M)
   sudo install -d -o 999 -g 999 -m 700 /srv/pgdata/data
   ```
3. Restore:
   ```sh
   $C run --rm --no-deps -u postgres db pgbackrest-restore latest
   # or:  … pgbackrest-restore "2026-12-20 03:00:00+00"
   ```
4. `$C up -d db`, wait until `$C exec -u postgres db psql -U agentsdr -d agentsdr -c 'select pg_is_in_recovery()'`
   says `f`, then check the data.
5. Start the app. Readiness applies any migration the copy lacks.
6. After a restore to an earlier time, run the steps in
   `docs/baserow-cloud/recovery.md` (a recovery hold, the deletion ledger,
   what providers sent since). Emails sent after T are not in the copy.

The recovered database archives a new timeline into the same repository,
and the next scheduled backup is taken from it. A new full backup right
away is wise: `sudo ./db-backup.sh full`.

## Tested

`scripts/e2e/pgbackrest-pitr.ts` runs all of this nightly (scheduled.yml)
against an S3-compatible stand-in: init, an encrypted full backup, writes
after it, a drill to a time between them that must hold exactly the rows
written before that time, a drill that must fail, and a real recovery that
must refuse a non-empty directory, then restore, promote, take writes and
archive its new timeline.

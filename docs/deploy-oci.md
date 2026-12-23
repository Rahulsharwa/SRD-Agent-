# Deploying on Oracle Cloud (OCI)

AgentSDR in production on Oracle Cloud Infrastructure: one application VM
behind an OCI load balancer, PostgreSQL 17 on its own private VM, backups in
Object Storage, secrets in Vault, SSH only through Bastion, Cloudflare in
front. Every resource here is within OCI's Always Free limits. The one
open question is the NAT and service gateways, which an Always Free-only
tenancy may not be allowed (§0 says how to check, and what to do if not).

You create the cloud resources in the OCI Console; this repository holds
the files they run (`docker-compose.oci.yml`, `docker-compose.oci-db.yml`,
`docker/postgres/`, `scripts/oci/`, `.github/workflows/deploy.yml` and
`backup.yml`).

> **Status (22 Dec 2026).** Everything here is in the repository; none of
> it has run on OCI yet. The first real deploy will show what needs tuning.

```
Internet ── Cloudflare (DNS, WAF, TLS) ── OCI Load Balancer (public subnet, 443)
                                               │  :3000, /api/health/ready
                                        App VM (private subnet)
                                               │  :5432
                                        DB VM (private subnet) ── Object Storage (WAL + backups)
          NAT gateway: outbound for the private subnets (GHCR, OpenRouter, Emailit, …)
          Service gateway: Object Storage, Vault, Logging, Monitoring without the internet
          Bastion: the only way in over SSH (deploys and you)
```

## 0. Before you create anything

### Free-tier limits (checked 22 Dec 2026, Oracle's Always Free page)

| Resource | Always Free | This setup |
| --- | --- | --- |
| Ampere A1 | 2 OCPU, 12 GB in total (1,500 OCPU-h, 9,000 GB-h a month) | app VM 1 OCPU / 6 GB, DB VM 1 OCPU / 6 GB — the whole allowance |
| Block storage | 200 GB, 5 volume backups | 2 × 50 GB boot + 100 GB DB data volume |
| Object Storage | 20 GB (Always Free only) or 10 GB Standard (paid account) | WAL + backups, about 14 days |
| Flexible Load Balancer | 1, 10 Mbps | 1 |
| Vault | software keys free, 150 secrets | about 12 secrets |
| Bastion | free | 1 |
| Monitoring / Notifications | 500 M data points / 1,000 emails a month | app metrics every minute, alarms by email |
| Logging | 10 GB a month | app and Postgres logs |
| Outbound data | 10 TB a month | |

A second application VM does **not** fit the free A1 allowance; add it only
when needed, and approve the cost first. The app is ready for it (see §12).

### Check the gateway limits (decides the network layout)

Console → Governance → **Limits, Quotas and Usage**, service *Networking*,
look for `nat-gateway-count` and `service-gateway-count`.

- **1 or more**: follow this guide as written (private subnets).
- **0** (an Always Free-only tenancy): either upgrade to *Pay As You Go*
  (Always Free resources stay free; a card is required; do it only with
  approval) or use the **fallback** in §3: the app VM in a public subnet that
  admits only the load balancer, the DB VM private with no internet.

Upgrading also stops Oracle from reclaiming an Always Free VM that is idle
for 7 days (below 20 % CPU, network and memory), which matters for the DB VM.

### Guard against charges

1. **Compartment** `agentsdr` for everything below.
2. **Budget** on it (Billing → Budgets): amount ₹1, alert at 100 % of actual
   spend, to your email. Any charge at all emails you.
3. **Quotas** (Governance → Quotas) so nothing larger can be created by mistake:
   ```
   zero compute-core quotas in compartment agentsdr
   set compute-core quota standard-a1-core-count to 2 in compartment agentsdr
   set compute-memory quota standard-a1-memory-count to 12 in compartment agentsdr
   ```

## 1. Identity

- **Dynamic group** `agentsdr-vms`: `ALL {instance.compartment.id = '<agentsdr compartment OCID>'}`.
- **Deploy user** `agentsdr-deploy` (an API key only, no console password), in group `agentsdr-deployers`.
- **Policies** (compartment `agentsdr`):
  ```
  Allow dynamic-group agentsdr-vms to read secret-bundles in compartment agentsdr
  Allow dynamic-group agentsdr-vms to use metrics in compartment agentsdr where target.metrics.namespace='agentsdr'
  Allow dynamic-group agentsdr-vms to use log-content in compartment agentsdr
  Allow dynamic-group agentsdr-vms to read objectstorage-namespaces in compartment agentsdr

  Allow group agentsdr-deployers to use bastion in compartment agentsdr
  Allow group agentsdr-deployers to manage bastion-session in compartment agentsdr
  Allow group agentsdr-deployers to read instances in compartment agentsdr
  Allow group agentsdr-deployers to read instance-agent-plugins in compartment agentsdr
  Allow group agentsdr-deployers to read subnets in compartment agentsdr
  Allow group agentsdr-deployers to read vcn in compartment agentsdr
  Allow group agentsdr-deployers to read vnic-attachments in compartment agentsdr
  Allow group agentsdr-deployers to read vnics in compartment agentsdr
  Allow group agentsdr-deployers to inspect work-requests in compartment agentsdr
  ```
  The deploy user can open a Bastion session and nothing else: it cannot
  read secrets, change networks or create instances.
- **Backup bucket** `agentsdr-backups` (Object Storage, Standard, private,
  versioning off) and a **backup user** `agentsdr-backup` (no console
  password, no API key) in group `agentsdr-backups`, whose only right is
  that bucket. Create a *Customer secret key* for it (user → Customer secret
  keys); the key and secret go into Vault as `PGBACKREST_REPO1_S3_KEY` and
  `PGBACKREST_REPO1_S3_KEY_SECRET` (§2). pgBackRest uses OCI's
  S3-compatible API, which signs with such a key:
  ```
  Allow group agentsdr-backups to read buckets in compartment agentsdr where target.bucket.name='agentsdr-backups'
  Allow group agentsdr-backups to manage objects in compartment agentsdr where target.bucket.name='agentsdr-backups'
  ```
  The S3 API puts new buckets in the root compartment unless the tenancy's
  *Object Storage settings* name another; create the bucket in the Console,
  in `agentsdr`, before the first backup.

## 2. Vault and secrets

Create a Vault (software-protected keys are free) and a master key, then one
secret per value. Generate random values with `openssl rand -hex 32`.

| Secret | Used by | Notes |
| --- | --- | --- |
| `DATABASE_URL` | app | `postgres://agentsdr:<password>@<DB VM private IP>:5432/agentsdr` |
| `POSTGRES_PASSWORD` | DB VM | the same password |
| `BETTER_AUTH_SECRET`, `INTEGRATION_CREDENTIALS_KEY`, `UNSUBSCRIBE_SECRET` | app | **the current production values** when moving an existing install: the data is encrypted with them |
| `RESEND_API_KEY` | app | sign-in emails and alerts |
| `BACKUP_ENCRYPTION_KEY` | DB VM | logical backups (`scripts/backup-database.ts`) |
| `PGBACKREST_REPO1_CIPHER_PASS` | DB VM | pgBackRest encryption |
| `PGBACKREST_REPO1_S3_KEY`, `PGBACKREST_REPO1_S3_KEY_SECRET` | DB VM | a *Customer secret key* (S3-compatible) of a user that may write only the backup bucket |
| `METRICS_TOKEN` | app, metrics timer | protects `/api/metrics` |

Then on each VM, `/opt/agentsdr/secrets.list` maps env names to secret OCIDs
(`ENV_NAME ocid1.vaultsecret…`, one per line) and
`scripts/oci/fetch-secrets.sh` writes them to `/run/agentsdr/app.env` (tmpfs,
mode 600) before each start. Nothing secret is stored on disk.

## 3. Network

**VCN** `agentsdr-vcn`, `10.0.0.0/16`:

| Subnet | CIDR | Type | Route table |
| --- | --- | --- | --- |
| `lb` | 10.0.1.0/24 | public | internet gateway |
| `app` | 10.0.2.0/24 | private | 0.0.0.0/0 → NAT gateway; *All <region> services* → service gateway |
| `db` | 10.0.3.0/24 | private | the same as `app` |

**Network security groups** (rules on NSGs, not security lists):

| NSG | Ingress | Egress |
| --- | --- | --- |
| `nsg-lb` | TCP 443 from each [Cloudflare IP range](https://www.cloudflare.com/ips/) | TCP 3000 to `nsg-app` |
| `nsg-app` | TCP 3000 from `nsg-lb`; TCP 22 from the Bastion's private IP | all (via NAT / service gateway) |
| `nsg-db` | TCP 5432 from `nsg-app`; TCP 22 from the Bastion | all (via NAT / service gateway) |

Nothing else is reachable from anywhere. Update `nsg-lb` when Cloudflare
publishes new ranges.

**Bastion** `agentsdr-bastion` on the `app` subnet, CIDR allow-list = your
own IP plus `0.0.0.0/0` only if GitHub-hosted runners must deploy (their IPs
change; the session itself still needs an OCI API key and is limited to the
app VM). Enable the *Bastion* plugin of the Oracle Cloud Agent on both VMs.

**Fallback (no NAT gateway):** put the app VM in the public `lb` subnet with
a public IP, `nsg-app` unchanged (still only 3000 from `nsg-lb`), and give
the DB subnet no route out. The DB VM then needs its images and packages
copied over through Bastion, and pgBackRest reaches Object Storage only
through the service gateway; if that is also 0, backups run from the app VM.
Prefer the upgrade.

## 4. The two VMs

Both: shape `VM.Standard.A1.Flex`, 1 OCPU, 6 GB, **Oracle Linux 9** (user
`opc`, which `deploy.yml` uses), boot volume 50 GB, no public IP, in their
subnet and NSG. On each:

```sh
sudo dnf install -y dnf-plugins-core python3-pip
sudo dnf config-manager --add-repo https://download.docker.com/linux/rhel/docker-ce.repo
sudo dnf install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
sudo systemctl enable --now docker
sudo dnf install -y jq            # post-metrics.sh and the backup scripts read JSON
sudo pip3 install oci-cli          # fetch-secrets.sh and the metrics timer use the instance principal
sudo mkdir -p /opt/agentsdr && sudo chmod 750 /opt/agentsdr
```

### DB VM

1. Attach a 100 GB block volume, format it and mount it at `/srv/pgdata`
   (fstab with `_netdev,nofail`); `sudo install -d -o 999 -g 999 -m 700 /srv/pgdata/data`
   (999 is the image's postgres user).
2. Copy `docker-compose.oci-db.yml`, `docker/postgres/` and, from
   `scripts/oci/`, `fetch-secrets.sh`, `db-backup.sh`, `restore-drill.sh`
   and `systemd/` to `/opt/agentsdr/`.
3. `/opt/agentsdr/.env` (read by compose): `DB_LISTEN_ADDRESS=<this VM's private IP>`.
   `/opt/agentsdr/app.config`: the `PGBACKREST_REPO1_S3_ENDPOINT`, `_REGION`
   and `_BUCKET` settings (`docker/postgres/README.md`). `secrets.list`:
   `POSTGRES_PASSWORD` and the three `PGBACKREST_*` secrets (§2).
4. Start it, create the backup stanza, take the first backup and turn on
   the schedule:
   ```sh
   cd /opt/agentsdr
   sudo ./fetch-secrets.sh
   sudo docker compose -f docker-compose.oci-db.yml up -d --build
   sudo docker compose -f docker-compose.oci-db.yml exec -u postgres db pgbackrest-init
   sudo ./db-backup.sh full
   sudo cp systemd/* /etc/systemd/system/ && sudo systemctl daemon-reload
   sudo systemctl enable --now agentsdr-backup-full.timer agentsdr-backup-diff.timer
   ```
5. Record the VM's SSH host key for GitHub, as for the app VM:
   `ssh-keyscan -t ed25519 localhost` → `OCI_DB_HOST_KEY` (§6).

Backups, the weekly drill and recovery: §8 and `docker/postgres/README.md`.

### App VM

1. Log Docker in to GHCR with a **read-only** token (a fine-grained token
   with *packages: read*, kept in Vault):
   `sudo docker login ghcr.io -u <github user> --password-stdin`.
2. `/opt/agentsdr/app.config` (plain settings):
   ```
   NODE_ENV=production
   APP_URL=https://app.example.com
   DATABASE_SSL=disable
   DB_POOL_MAX=8
   AUTH_EMAIL_FROM=AgentSDR <no-reply@example.com>
   ALERT_EMAIL_TO=you@example.com
   ```
   (`DATABASE_SSL=disable` because the DB is reached only inside the VCN.)
3. `/opt/agentsdr/secrets.list` with the app's secrets (§2).
4. Record the VM's SSH host key for GitHub: `ssh-keyscan -t ed25519 localhost`
   (on the VM) → the `OCI_APP_HOST_KEY` secret, without the leading host name.

The first deploy (§7) brings the app up and copies `post-metrics.sh` and
`systemd/` to `/opt/agentsdr`. Then turn on the metrics (§9):
`sudo cp /opt/agentsdr/systemd/agentsdr-metrics.* /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now agentsdr-metrics.timer`.

## 5. Load balancer and Cloudflare

1. **Load balancer**: Flexible, 10 Mbps min and max, public, subnet `lb`, NSG `nsg-lb`.
   - Backend set: policy *Least connections*; health check HTTP, port 3000,
     path `/api/health/ready`, status 200, interval 10 s, timeout 3 s, retries 3.
   - Backend: the app VM's private IP, port 3000.
   - Certificate: a **Cloudflare origin certificate** for your host name
     (Cloudflare → SSL/TLS → Origin Server), uploaded to the load balancer.
   - Listener: HTTPS 443 with that certificate. No HTTP listener.
2. **Cloudflare**: an `A` record for `app.example.com` → the load balancer's
   public IP, **proxied**; SSL/TLS mode **Full (strict)**; *Always Use HTTPS*
   on; the managed WAF rules on (free plan).

Webhooks (Emailit, Cal.com, Better Auth OAuth) use this host name, so they
reach whichever app instance is healthy.

Sign-in rate limiting reads each visitor's address from Cloudflare's
`CF-Connecting-IP` (`src/lib/auth/server.ts`), because `X-Forwarded-For` holds
two addresses here and would put every user in one shared bucket. That header
is trustworthy only while `nsg-lb` admits nothing but Cloudflare: keep it that way.

## 6. GitHub

Repository secrets for `.github/workflows/deploy.yml`, `backup.yml` and
`scheduled.yml`:

| Secret | Value |
| --- | --- |
| `OCI_USER_OCID`, `OCI_TENANCY_OCID`, `OCI_FINGERPRINT`, `OCI_PRIVATE_KEY`, `OCI_REGION` | the deploy user's API key |
| `OCI_BASTION_OCID` | the Bastion |
| `OCI_APP_INSTANCE_OCID`, `OCI_APP_PRIVATE_IP` | the app VM |
| `OCI_APP_HOST_KEY` | from §4 |
| `OCI_DB_INSTANCE_OCID`, `OCI_DB_PRIVATE_IP`, `OCI_DB_HOST_KEY` | the DB VM, for the weekly restore drill (`backup.yml`) |
| `EVAL_OPENROUTER_API_KEY` | optional: an OpenRouter key used only by the weekly AI evaluation (`scripts/eval`), with a small credit limit set on the key at OpenRouter. Without it the evaluation is skipped. It covers reply classification (stops itself at 60 calls or $0.50) and the First-touch and Follow-up writers, whose drafts must pass the same checks as a live draft (30 calls or $0.50). At most about $1 a week. |

The repository is private on GitHub Free, so branch protection and
deployment environments are unavailable. The gate is the workflow itself:
it deploys only a commit that is on `main` and whose CI `required` check
passed (§7). Work goes branch → pull request → CI green → merge.

## 7. Deploy and roll back

Actions → **Deploy to production (OCI)** → *Run workflow*:

- **deploy**, with the full commit SHA from `main`. The workflow refuses a
  commit that is not on `main` or whose `required` check did not pass; builds
  the arm64 image (emulated, so allow 20–40 minutes); pushes it to GHCR; opens
  a 30-minute Bastion session with a key made for this run; and runs
  `scripts/oci/deploy-remote.sh` on the VM. That fetches secrets, starts the
  image **by digest** (its entrypoint applies schema migrations first) and
  waits up to 120 s for `/api/health/ready` to report ready *for this
  commit*. If it does not, the VM starts the previous digest again and the
  run fails.
- **rollback**: starts the previous release's digest. Migrations are
  expand-only (CLAUDE.md), so no database change is needed. Running it again
  switches back.

Every outcome is a line in `/opt/agentsdr/releases.log` on the VM.

With one app VM a deploy has a short gap (the old container drains for up to
45 s, then the new one starts); the load balancer answers 502 meanwhile.
With two VMs, deploy them one at a time (§12) and there is none.

### Moving the existing production database

1. Pause sending on the current deployment (`PAUSE_EMAIL_OUTBOUND=true`,
   `PAUSE_CRM_AUTOSEND=true`) and stop its background work.
2. `pg_dump -Fc` the current database; copy it to the DB VM through Bastion.
3. `pg_restore --no-owner -d agentsdr` into the new PostgreSQL; then
   `bun run db:migrate` and `bun run db:check` against it (from the app VM).
4. Deploy (above), sign in, check Settings → Monitoring, then unpause.
5. Point Cloudflare at the load balancer; update the Emailit and Cal.com
   webhook URLs if the host name changed.

## 8. Backups and point-in-time recovery

On the DB VM, pgBackRest (in the Postgres image, `docker/postgres/`)
archives every WAL segment to Object Storage as it fills, and at least every
15 minutes. It takes a full backup every Sunday and a differential on the
other days (01:30 UTC, systemd timers), and keeps two full backups with
their WAL: two to three weeks in which the database can be recovered to any
second. Everything is encrypted (AES-256) and compressed before it leaves
the VM.

### The offline record (keep it outside OCI)

Vault lives in the same tenancy as the backups. If the tenancy, the
compartment or Vault is lost or locked, the backups and the data in them
are unreadable unless these values also exist somewhere else. Keep them in
a password manager entry (or a printed sheet in a safe), not in OCI, not in
GitHub, and not on either VM:

| Value | Why |
| --- | --- |
| `PGBACKREST_REPO1_CIPHER_PASS` | Without it no pgBackRest backup or WAL can be read |
| `INTEGRATION_CREDENTIALS_KEY` | Decrypts every integration credential stored in the database |
| `BETTER_AUTH_SECRET` | Decrypts the OAuth signing key; changing it signs everyone out |
| `BACKUP_ENCRYPTION_KEY` | Decrypts the logical backups (`scripts/backup-database.ts`) |
| `UNSUBSCRIBE_SECRET` | Unsubscribe links in emails already sent are signed with it |
| Repository location | Region, Object Storage namespace, bucket `agentsdr-backups`, path `/pgbackrest`, stanza `agentsdr` |
| `POSTGRES_USER` | The superuser name (`agentsdr`) |

The S3 customer secret key need not be kept: a new one is issued in the
Console (Identity → your user → Customer secret keys). Write the date on
the entry, and update it the same day any of these values is rotated; an
old passphrase cannot read backups taken after the change.

**Check it twice a year**, and after every rotation: on any machine with
Docker (not the DB VM), follow "Recover on a new server" in
`docker/postgres/README.md` with the values from the entry only, to a
throwaway volume, then delete the volume. If the entry cannot restore,
fix it before anything else.

Every backup is recorded in `database_backups`; Settings → Monitoring shows
**Database backup** (warning after 26 h, critical after 50 h or a failed
attempt) and **WAL archive** (critical when the last push failed).

**The weekly drill.** `.github/workflows/backup.yml` (Sundays 04:00 UTC, or
by hand with a target time) opens a Bastion session to the DB VM and runs
`restore-drill.sh`. It restores the newest backups to one hour ago in a
throwaway container with no published port and WAL archiving off, then
checks the copy:
- WAL replayed to within 30 minutes of the target;
- `pg_amcheck` passes on every table and index;
- the schema is AgentSDR's.

It then deletes the copy and records the result as **Restore drill**. A
failure fails the workflow (GitHub emails you) and turns the check
critical.

The restored copy needs as much space as the database, under
`/srv/pgdata/drill` on the data volume.

**To recover** (to the latest WAL, or to a time T): follow "Recover" in
`docker/postgres/README.md`. In short: stop the app, stop the database, set
its data directory aside, run `pgbackrest-restore latest` (or `"<T>"`),
start the database, check it, then start the app. When the DB VM itself
is gone, "Recover on a new server" in the same README rebuilds it from the
offline record alone.

`scripts/e2e/pgbackrest-pitr.ts` proves all of this nightly against an
S3-compatible stand-in. The logical backup (`scripts/backup-database.ts`)
remains available as a portable, independent copy, taken by hand before
risky work.

## 9. Monitoring and alerts

- **Health**: the load balancer checks `/api/health/ready`. UptimeRobot
  (free; create the monitor yourself) checks
  `https://app.example.com/api/health/live` every 5 minutes from outside and
  emails you when it stops answering.
- **The app's own checks** (Settings → Monitoring, every minute): stuck,
  uncertain or duplicate sends, dead letters, workers, Baserow, connections,
  storage, WAL archive, backups, the restore drill, each organization's API
  usage budgets (80% warns, 100% is critical) and the platform AI cap
  (`PLATFORM_MONTHLY_AI_CAP_USD`). When one gets worse, the
  address in `ALERT_EMAIL_TO` is emailed (through Resend or Emailit, at most
  once an hour per check), naming the runbook row below. The same page shows
  each organization's Emailit delivery per day.
- **App metrics**: `agentsdr-metrics.timer` on the app VM runs
  `scripts/oci/post-metrics.sh` every minute. It reads `/api/metrics` (the
  `METRICS_TOKEN` bearer; refused through Cloudflare) and posts it to OCI
  Monitoring, namespace `agentsdr`, with the instance principal:
  - `queue_pending` and `queue_oldest_minutes` per queue;
  - `sends_last_hour` per outcome;
  - AI calls, errors and USD cost per provider in the last hour (`ai_*`);
  - `check_severity` (0 ok, 1 warning, 2 critical) and `check_failing` per
    check;
  - `request_errors_5m`, `ready`, `database_up` and `metrics_scrape_ok`.
- **Logs**: the Oracle Cloud Agent's *Custom Logs Monitoring* plugin (the
  unified agent) ships `/var/lib/docker/containers/*/*-json.log` to a log
  group `agentsdr`. The app writes one JSON line per server error
  (`"event":"request_error"`, the route template, digest and commit; never the
  message).
- **Alarms** (OCI Monitoring → Alarm definitions, all to the Notifications
  topic `agentsdr-alerts` with your email). Suggested, each pointing at the
  runbook row:

  | Alarm | Query (namespace `agentsdr`) | Severity |
  | --- | --- | --- |
  | Not ready | `ready[1m].max() < 1` for 2 min, or `metrics_scrape_ok[1m].absent()` | critical |
  | Duplicate send | `check_severity[1m]{check = "email.duplicate_send"}.max() >= 2` | critical |
  | Send stuck | `check_severity[1m]{check = "email.stuck_send"}.max() >= 2` | critical |
  | Backup too old | `check_severity[5m]{check = "database.backup"}.max() >= 1` | warning |
  | WAL archive failing | `check_severity[5m]{check = "database.wal_archive"}.max() >= 2` | critical |
  | Queue too old | `queue_oldest_minutes[5m].max() > 60` | warning |
  | 5xx rate | `request_errors_5m[5m].max() > 20` | warning |
  | AI spend | `ai_cost_usd_last_hour[1h].max() > <your hourly budget>` | warning |
  | Spend cap | `check_severity[5m]{check = "spend.platform_cap"}.max() >= 1` | warning |

  Add the free VM metrics too (namespace `oci_computeagent`: disk, memory)
  at 80 %.

### Runbook

| Alert | What to do |
| --- | --- |
| **Not ready** (load balancer backend unhealthy over 2 min) | Bastion to the app VM; `docker compose -f /opt/agentsdr/docker-compose.oci.yml logs --tail 200 app`; `curl -s localhost:3000/api/health/ready` names the failing check (database, schema, workers). Database → the DB VM. Schema → a migration failed at start: read the log, fix forward or roll back. |
| **Send stuck** / **Uncertain emails** | Settings → Monitoring → the held sends. The reconciler settles them; anything still held after 30 minutes waits for a person to say "it was sent" or "it was not sent". Never resend by hand. |
| **Duplicate send** (critical) | Pause sending at once (`PAUSE_EMAIL_OUTBOUND=true` in `app.config`, `fetch-secrets.sh`, `up -d`), then investigate the two attempts in `outreach_send_attempts`. |
| **Queue too old** | A background loop is stuck or paused: check worker heartbeats in Settings → Monitoring and the app log; restart the app if a loop died. |
| **WAL archive failing** / **Backup too old** | On the DB VM: `docker compose … exec db pgbackrest --stanza=agentsdr check`; usually Object Storage credentials or a full bucket. |
| **Disk / Object Storage over 80 %** | Prune with `pgbackrest expire`, lower retention, or add storage (paid; ask first). |
| **5xx rate** | The app log in OCI Logging (search `"level":"error"`); roll back if a deploy caused it. |
| **Spend at 80 % / 100 %** | `spend.budget`: an organization's budget on its API Usage page is near or at its limit. At 100 % the calls it covers are refused (model calls, and Apify, SignalHire and EmailVerify calls), recorded as `blocked`; SignalHire and EmailVerify bill in credits, so their budgets are Provider rules measured in credits; Lead Discovery pauses with a note, and an approval budget waits for an owner to resume it. `spend.platform_cap`: model spend across every organization reached `PLATFORM_MONTHLY_AI_CAP_USD` and every AI call is refused until the month turns or the cap is raised. Raise either only on purpose. |

### Slow queries

The database container preloads `pg_stat_statements`. Once a week, or when
the app feels slow, on the DB VM:

```sh
docker compose -f /opt/agentsdr/docker-compose.oci-db.yml exec db psql -U agentsdr -d agentsdr -c "CREATE EXTENSION IF NOT EXISTS pg_stat_statements"
docker compose -f /opt/agentsdr/docker-compose.oci-db.yml exec db psql -U agentsdr -d agentsdr -c "
  SELECT round(total_exec_time) AS total_ms, calls, round(mean_exec_time::numeric, 1) AS mean_ms, left(query, 120) AS query
  FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 15"
```

A query that leads by total time and filters on columns no index starts
with gets an index, as its own migration (`CREATE INDEX CONCURRENTLY`, in a
file that starts with `-- migrate:no-transaction`; CLAUDE.md). Reset the
counters afterwards with `SELECT pg_stat_statements_reset()`.

### Emergency pause

Everything that sends can be paused without a deploy: put the flags in
`/opt/agentsdr/app.config`, then `sudo /opt/agentsdr/fetch-secrets.sh && sudo
docker compose -f /opt/agentsdr/docker-compose.oci.yml up -d`:
`PAUSE_EMAIL_OUTBOUND`, `PAUSE_CRM_AUTOSEND`, `PAUSE_CRM_FOLLOWUP_DRAFTS`,
`PAUSE_CAMPAIGN_MUTATIONS`, `PAUSE_GRID_WORKER`, `PAUSE_BASEROW_SYNC`.

## 10. Baserow

Lead Discovery syncs to Baserow. On OCI, keep using **Baserow Cloud** (the
free VMs have no room for a self-hosted Baserow, which wants about 2 GB on
its own); nothing in this guide changes the sync.

## 11. What is not here

- Prometheus and Grafana: OCI Monitoring covers the metrics.
- Redis: the job queues are PostgreSQL tables with `SKIP LOCKED` and leases.
- A long-lived staging server: CI starts a throwaway stack of the production
  image for every pull request (`.github/workflows/staging.yml`).

## 12. A second application VM (later, paid)

The app is safe on several instances: every background loop claims its work
in the database, `scripts/e2e/multi-instance-send.ts` proves no email goes
twice with two instances (including one stopped mid-send), and on SIGTERM an
instance drains its work. To add one: create it like §4, add it to the load
balancer's backend set, keep `DB_POOL_MAX` × instances under Postgres's
`max_connections`, and deploy to one VM at a time (drain it in the backend
set, deploy, wait for ready, put it back).

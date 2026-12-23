# AgentSDR DevOps: how the system works

What the DevOps setup does, how each part works, and what happens in
real situations. Status of each piece: `docs/devops-implementation-status.md`.
Step-by-step commands: `docs/deploy-oci.md`.

The diagrams are Mermaid; GitHub and most editors draw them.

## 1. What is covered

| Area | What it does | Where |
| --- | --- | --- |
| Code checks (CI) | Every pull request: type check, lint, 1,452 unit tests, build, fresh-install DB test, migration rules, security scans, a throwaway staging stack with the core e2e tests | `.github/workflows/ci.yml`, `staging.yml` |
| Releases | Started by hand, only for a commit on `main` whose CI passed; image pinned by digest; automatic rollback if it does not become ready | `deploy.yml`, `scripts/oci/deploy-remote.sh` |
| Health | `live` (process up) and `ready` (database, schema, workers, not shutting down) | `/api/health/live`, `/api/health/ready` |
| Safe sending | Each email sent once, even with two app servers or a server killed mid-send; graceful stop | `multi-instance-send` e2e, `src/lib/runtime/shutdown.ts` |
| Schema changes | Expand-only migrations, applied at start; the previous image still works on the new schema | `db/migrations/`, `scripts/db/migrate.ts` |
| Backups | Continuous WAL archive, weekly full + daily differential, encrypted, point-in-time restore, weekly restore drill | `docker/postgres/`, `backup.yml` |
| Monitoring | Metrics every minute to OCI Monitoring, error logs to OCI Logging, alert emails, an outside uptime check | `/api/metrics`, `checks.server.ts` |
| Spend limits | Per-organization budgets (dollars or credits), a platform AI cap, pause instead of fail | `src/lib/api-usage/` |
| AI quality | Weekly evaluation of reply classification and the email writers, on its own capped key | `scripts/eval/` |

## 2. The system on Oracle Cloud

```mermaid
flowchart LR
  user([People using AgentSDR]) --> cf[Cloudflare<br/>DNS, TLS, WAF]
  hooks([Emailit / Cal.com webhooks]) --> cf
  cf -->|443, Cloudflare IPs only| lb[OCI Load Balancer<br/>public subnet]
  lb -->|3000, checks /api/health/ready| app

  subgraph vcn[OCI VCN 10.0.0.0/16]
    subgraph appnet[Private app subnet]
      app[App VM<br/>Docker: AgentSDR image<br/>web + background workers]
    end
    subgraph dbnet[Private DB subnet]
      db[(DB VM<br/>PostgreSQL 17 + pgBackRest)]
    end
    app -->|5432| db
  end

  app -->|NAT gateway| ext([OpenRouter, Emailit, Gmail,<br/>Apify, SignalHire, Resend])
  db -->|service gateway| os[(Object Storage<br/>encrypted backups + WAL)]
  app -->|instance principal| vault[OCI Vault<br/>secrets]
  db --> vault
  app -->|metrics every minute| mon[OCI Monitoring,<br/>Logging, Notifications]
  admin([You]) -->|SSH only through| bastion[OCI Bastion] --> app
  bastion --> db
  uptime([UptimeRobot]) -->|/api/health/live| cf
```

- Nothing on the VMs is reachable from the internet; only the load balancer is public.
- Secrets live in Vault and are read at start into memory (`fetch-secrets.sh`).
- Both VMs fit the Always Free allowance (1 OCPU / 6 GB each).

## 3. Workflow: from a code change to production

```mermaid
flowchart TD
  a[Change on a branch] --> b[Pull request]
  b --> ci{CI: typecheck, lint, tests, build,<br/>fresh install, migrations, scans,<br/>staging stack + core e2e}
  ci -->|any job fails| fix[Fix and push again] --> ci
  ci -->|'required' passes| m[Merge to main]
  m --> d[You start deploy.yml<br/>with the commit SHA]
  d --> g{Is the SHA on main AND<br/>did 'required' pass for it?}
  g -->|no| stop[Refused: nothing deployed]
  g -->|yes| img[Build arm64 image, push to GHCR,<br/>record its digest]
  img --> bs[Open a Bastion session to the app VM]
  bs --> run[deploy-remote.sh: refresh secrets,<br/>start the image by digest]
  run --> mig[Entrypoint applies new migrations<br/>under an advisory lock]
  mig --> rd{Ready for THIS commit<br/>within 120 s?}
  rd -->|yes| ok[Release logged in releases.log<br/>load balancer sends traffic]
  rd -->|no| rb[Previous digest started again<br/>run fails, GitHub emails you]
```

- **Rollback by hand:** run `deploy.yml` with `rollback`. It starts the
  previous image. No database step is needed, because migrations only add.
- **Nightly:** the same staging stack runs the full e2e suite (18 scripts) plus
  the security scans, so a new advisory is caught without a code change.

## 4. Workflow: a request and the health checks

```mermaid
sequenceDiagram
  participant LB as Load balancer
  participant App as App container
  participant DB as PostgreSQL
  LB->>App: GET /api/health/ready (every few seconds)
  App->>DB: select 1 (2 s limit), schema version
  App-->>LB: 200 ready / 503 with the failing check
  Note over LB,App: Only ready backends get traffic
  LB->>App: user request
  App->>DB: queries, always filtered by organization
  App-->>LB: response
```

- `live` never touches the database: Docker's health check uses it, and
  UptimeRobot watches it from outside.
- `ready` is what the load balancer and the deploy script trust.

## 5. Workflow: background work and safe sending

```mermaid
flowchart TD
  t[Worker loop tick<br/>send, CRM jobs, follow-ups,<br/>generation, sync, monitoring] --> c{Claim the work<br/>SKIP LOCKED / compare-and-set /<br/>advisory lock}
  c -->|another instance has it| skip[Skip]
  c -->|claimed| re[Re-read lead and campaign<br/>just before the provider call]
  re -->|replied, stopped, suppressed| no[Do not send]
  re -->|still due| send[Provider call with idempotency key]
  send -->|accepted| sent[Marked sent]
  send -->|rejected| retry[Failed, retried up to the limit]
  send -->|timeout| unc[Uncertain: reconciled,<br/>never re-sent blind]
```

**Graceful stop (deploys, restarts):** on SIGTERM readiness turns 503, loops
stop claiming, in-flight calls get up to 45 s, unused claims are released so
the other instance can take them at once.

## 6. Workflow: backups and recovery

```mermaid
flowchart LR
  pg[(PostgreSQL)] -->|every WAL segment,<br/>at least every 15 min| s3[(Object Storage<br/>AES-256, zstd)]
  timer[systemd timers 01:30 UTC] -->|Sun full, Mon-Sat differential| s3
  s3 -->|Sunday 04:00 UTC drill| drill[Throwaway container:<br/>restore to 1 h ago,<br/>pg_amcheck, schema check]
  drill --> rec[Result in database_backups<br/>and Settings, Monitoring]
  off[[Offline record, outside OCI:<br/>passphrase, app keys,<br/>repository location]] -.->|if OCI or Vault is lost| new[Restore on a new server]
  s3 -.-> new
```

- Point-in-time recovery for about two to three weeks.
- A failed backup or drill turns its monitoring check critical.
- Recovery with no original server is tested (`pgbackrest-pitr.ts` step 7).

## 7. Workflow: monitoring and alerts

```mermaid
flowchart LR
  app[App] -->|/api/metrics, token only| timer[metrics timer, every minute] --> mon[OCI Monitoring]
  mon -->|alarm| notif[OCI Notifications, email]
  app -->|one JSON line per error| logs[OCI Logging]
  app -->|checks.server.ts gets worse| resend[Alert email to ALERT_EMAIL_TO<br/>at most once per check per hour]
  up[UptimeRobot] -->|/api/health/live| app
```

Each alert names its runbook entry (`docs/deploy-oci.md` §9): not ready, send
stuck, uncertain emails, duplicate send (critical), old queue, WAL archive
failing, backup too old, disk or storage over 80 %, 5xx rate, spend at 80 % or
100 %.

## 8. Workflow: spend limits

```mermaid
flowchart TD
  call[Paid call: AI model, Apify,<br/>SignalHire, EmailVerify] --> b{Organization budget<br/>dollars or credits}
  b -->|under limit| p{Platform AI cap<br/>PLATFORM_MONTHLY_AI_CAP_USD}
  p -->|under| go[Call goes out, cost recorded]
  b -->|reached| pause[Refused as 'blocked'<br/>job pauses 15 min, no retry burned]
  p -->|reached| pause
  b -->|80 %| warn[Warning alert]
```

## 9. Use cases

| Situation | What happens on its own | What you do |
| --- | --- | --- |
| You fix a bug | CI checks the pull request; staging runs the core e2e | Merge when green, run `deploy.yml` with the SHA |
| Someone tries to deploy an untested commit | `deploy.yml` refuses: not on `main` or CI not green | Nothing |
| A release does not start (bad config, crash) | Not ready in 120 s, previous image started again, run fails | Read the log, fix, deploy again |
| A release starts but misbehaves (5xx rises) | 5xx alarm emails you | Run `deploy.yml` with `rollback` |
| You add a database column | Migration lint checks it is expand-only; it applies at start | Write it as `db/migrations/<time>-name.sql` |
| Two app servers run together | Each email is claimed by one; sent once | Nothing (proven by `multi-instance-send`) |
| A send times out at the provider | Marked uncertain and reconciled; never re-sent blind | Answer "sent / not sent" if still held after 30 min |
| Someone deletes data by mistake at 14:05 | WAL is archived continuously | Restore to 14:04 (`docker/postgres/README.md`, Recover) |
| The DB VM's disk dies | Backups are in Object Storage | Recover to `latest` on a new VM |
| OCI account or Vault is lost or locked | Backups are encrypted and unreadable without the passphrase | Restore from the offline record on a new server |
| A backup or drill fails | Check turns critical, alert email | Follow the runbook row |
| An organization's AI usage hits its budget | Calls refused, jobs pause, alert at 80 % and 100 % | Raise the budget on purpose, or wait for the month |
| SignalHire credits run high | Credit budget counts credits, not dollars | Set a credit rule for SignalHire |
| A new security advisory appears | Nightly scans fail | Update the dependency |
| The site is unreachable from outside | UptimeRobot alerts | Check Cloudflare, load balancer, then `ready` |
| A prompt change makes drafts worse | Weekly eval fails below its threshold | Look at the report, revert the prompt |

## 10. What runs when

| When | What |
| --- | --- |
| Every pull request and push to `main` | CI + staging (core e2e) |
| You start it | Deploy or rollback |
| Every minute | Metrics to OCI Monitoring; app checks evaluated |
| Every 15 min at most | WAL segment archived |
| Daily 01:30 UTC (Mon–Sat) | Differential backup |
| Sunday 01:30 UTC | Full backup |
| Sunday 04:00 UTC | Restore drill |
| Nightly 20:30 UTC | Full e2e suite, PITR test, security scans |
| Weekly, Sunday 21:30 UTC | AI evaluation (own key, about $1 at most) |
| Twice a year | Restore from the offline record on another machine |

## 11. Where things stand

The code, workflows and runbooks are built and tested locally. Not yet done
(needs your accounts or go-ahead): the OCI resources, GitHub secrets,
Cloudflare, UptimeRobot, the push, the first GitHub CI run and the first
deploy. See `docs/devops-implementation-status.md`.

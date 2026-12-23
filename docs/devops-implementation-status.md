# AgentSDR on OCI: what is done

Status on 23 Dec 2026, branch `campaign-types-v2`. Everything below is
committed locally (22 commits ahead of the remote), **not pushed**, and
**nothing has run on OCI yet**.

Legend: ✅ done and verified · 🟡 partly done or with a caveat · ⏳ waiting on you

## At a glance: the launch checklist

| Priority | Item | Status |
| --- | --- | --- |
| P0 | Review the API Usage dashboard | ✅ headless browser, 3 widths; wording fixed |
| P0 | Verify the first CI runs | 🟡 run locally in full; one nightly bug found and fixed. GitHub CI needs the push |
| P0 | Review knip's unused exports | ✅ 55 dead removed, the rest confirmed in use |
| P0 | SignalHire credit-based spend | ✅ budgets in credits, shown beside dollars |
| P0 | Backup passphrase recovery | ✅ offline record documented; recovery with no original server tested |
| P0 | Browser QA of every page (Playwright) | ✅ 321 of 327 checks pass; 2 production bugs and the QA report's items fixed (`docs/production-readiness.md`) |
| P1 | OCI account: gateway limits, PAYG, VCN, VMs, LB, Vault, Object Storage, Bastion | ⏳ you |
| P2 | Private repo, GitHub secrets, Cloudflare, UptimeRobot, `ALERT_EMAIL_TO`, `METRICS_TOKEN`, eval key | ⏳ you |
| P3 | Push, GitHub CI, manual deploy, checks on OCI, controlled launch | ⏳ your go-ahead |

| Improvement | Status |
| --- | --- |
| 1. SignalHire credits tracked apart from money | ✅ `18f9524` |
| 2. Passphrase outside OCI; recovery tested without the original VM | ✅ `e57f524` |
| 3. Weekly eval covers the First-touch and Follow-up writers | 🟡 `a9c06d3`; built and checked, not yet run on a real model (needs the eval key) |

## Step 0. Fix the send-safety failure ✅ `728c4e9`
- Root cause found and fixed; the duplicate-send check was not weakened.
- The fresh-install schema was fixed too.
- `send-safety` and the related e2e tests pass.

## Step 1. Health checks ✅ `e7165a4`
- `/api/health/live` answers while the app runs.
- `/api/health/ready` checks the database, migrations, workers and shutdown state.

## Step 2. Graceful shutdown and safe multiple instances ✅ `c03b3f7`
- On stop: readiness turns 503, work stops being claimed, in-flight sends finish.
- Two app instances send each email exactly once, even when one is killed
  (`multi-instance-send` e2e).

## Step 3. Safe migrations and rollback ✅ `ba94fff`
- Migrations live in `db/migrations/`, are expand-only, and are checked in CI.
- Readiness waits until migrations are applied.
- Rollback redeploys the previous image digest.

## Security fixes ✅ `9a20754`
- Vulnerable dependencies updated.
- Encryption tag length fixed.

## Step 4. CI, throwaway staging, free security scans ✅ `68899bc`, `244c813`
- CI builds the image and runs a throwaway staging stack with the core e2e set.
- Free scans: Trivy, Semgrep, gitleaks and Dependabot. The paid CodeQL is removed.
- Nightly run: the full e2e suite plus the security scans.
- Fix: two e2e scripts that only accept their own throwaway database now
  get one in the nightly job (they would have failed every night).

## Step 5. OCI deploy and runbook 🟡 `c0d7c67`
- Manual deploy only runs for a commit on `main` that passed CI.
- Deploys pin an image digest; a failed deploy rolls back automatically.
- Runbook `docs/deploy-oci.md`: network, VMs, Vault, load balancer, Bastion.
- ⏳ The OCI resources themselves are not created yet.

## Step 6. Backups and restore ✅ `14c644f`
- pgBackRest: continuous WAL archiving and point-in-time recovery.
- Encrypted backups to Object Storage: full weekly, differential daily.
- A weekly restore drill; monitoring flags an old backup or a failed drill.
- Proven locally on an S3 stand-in (22/22 checks), including recovery with
  no original server: everything deleted, rebuilt from the passphrase and
  repository settings alone; a wrong passphrase reads nothing. `e57f524`
- "The offline record" (`docs/deploy-oci.md` §8): what to keep outside OCI
  (backup passphrase, the app's encryption keys, repository location) and a
  twice-yearly restore from it on another machine.

## Step 7. Monitoring and alerts ✅ `842e789`
- `/api/metrics` (token only) is posted to OCI Monitoring every minute.
- Structured error logs for OCI Logging.
- Alert emails to `ALERT_EMAIL_TO`, at most one per check per hour.
- Emailit delivery per day on Settings → Monitoring.

## Step 8. Spending and retry limits 🟡 `a39de30`, `f1a367c`, `18f9524`, `a9c06d3`
- The existing per-organization budgets now also stop Apify, SignalHire and EmailVerify calls.
- New platform-wide AI cap: `PLATFORM_MONTHLY_AI_CAP_USD`.
- When a budget stops a call, the job pauses; it does not fail or burn retries.
- Alerts at 80% and 100% of a budget or the cap.
- Every queue already had retry limits; none were added.
- Budgets can be measured in provider credits (SignalHire, EmailVerify),
  apart from dollars; the API Usage page shows credits used beside spend.
- Weekly AI evaluation, each part with its own hard limit:
  - reply classification (60 calls or $0.50, 85% must be right);
  - the First-touch and Follow-up writers on the Corporate, Event, Occasion
    and follow-up records (30 calls or $0.50; 75% of drafts must pass the
    same checks as a live draft, V3 format included).
- 🟡 The evaluation has not run against a real model: it needs its own
  OpenRouter key. Checked with an invalid key (requests build, the budget
  stops the run).

## Step 9. Cost views and cleanup ✅ `96261a0`
- API Usage page: cost per lead, per booked meeting and per campaign.
- Seven unused packages removed, plus one dead dialog.
- Knip review of 444 unused exports: 127 are used by tests or scripts,
  258 only inside their own file (left as they are), 55 were dead and are
  removed (~790 lines). `99bfedd`
- API Usage page reviewed in a headless browser at 320, 768 and 1440 px;
  wording fixed. `7fcd5d7`
- Slow-query review with `pg_stat_statements` added to the runbook.

## Verification
- 1,452 unit tests pass.
- Typecheck, lint, workflow lint, migration lint and the tenancy contract pass.
- The production image builds and starts.
- The CI staging suite, run locally from a clean checkout of `a9c06d3`
  (same image, compose file and steps as `staging.yml`, full nightly set):
  image build, Trivy, readiness on this commit, tenancy contract, smoke,
  tenant isolation, all 18 e2e scripts and the graceful stop all pass.
  It found that `meeting-scheduling` and `discovery-execution` refuse the
  shared staging database by design; the nightly job now gives each its own
  throwaway database, and both pass that way.

## Known gaps
- The logical backup still runs by hand.
- GitHub CI has not run (nothing is pushed); the same staging suite was run
  locally instead (see Verification).
- The AI evaluation has not run against a real model.

## Your actions ⏳
1. Check the NAT and service gateway limits in the OCI Console.
2. Create the OCI resources from `docs/deploy-oci.md`.
3. Make the repository private and add the GitHub secrets:
   - the `OCI_*` secrets;
   - optionally `EVAL_OPENROUTER_API_KEY`.
4. Set up Cloudflare and share the hostname.
5. Create the UptimeRobot monitor.
6. Set the env values:
   - `ALERT_EMAIL_TO`;
   - `METRICS_TOKEN`;
   - optionally `PLATFORM_MONTHLY_AI_CAP_USD`.
7. Keep the offline record outside OCI (`docs/deploy-oci.md` §8): the
   backup passphrase, the app's encryption keys and the repository location.
8. Optional: GitHub Pro.
9. Tell me when to push.

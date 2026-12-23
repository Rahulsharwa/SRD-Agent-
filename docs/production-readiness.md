# Production readiness

Where AgentSDR stands before the first production deploy on OCI, what the
browser QA found and fixed, and the exact steps that remain. The how-to for
each step is in [`deploy-oci.md`](deploy-oci.md); the DevOps work behind it is
in [`devops-implementation-status.md`](devops-implementation-status.md).

## Verdict

The code is ready to deploy. What remains is account setup that only you can
do (OCI, GitHub, Cloudflare), then one manual deploy and a controlled launch.

| Check (23 Dec 2026, branch `campaign-types-v2`) | Result |
| --- | --- |
| `npx tsc --noEmit` | passes |
| `npm test` | 1,454 pass, 0 fail |
| CI on the pull request | see PR #2 |
| Local run of the staging suite (build, Trivy, readiness, tenancy, 18 e2e scripts) | passes |
| Browser QA, `bun run qa` (every page, 2 organizations, signed out, 4 widths) | 321 pass, 6 fail (Lead Discovery tap targets, left alone on purpose), 9 skipped (no data, or AI spend) |
| Server errors logged during the final QA run | 0 |

## What the browser QA found

The suite (`tests/playwright/`, guide in its README) runs against a disposable
copy of the database, with email test mode forced on and the background
workers off, so nothing is sent. It never clicks "Start sending".

### Two production bugs (fixed in `bdca61a`)

1. **Everyone would share one sign-in rate limit.** Behind Cloudflare and the
   load balancer, `X-Forwarded-For` holds two addresses. Better Auth will not
   trust that, so all users fell into one bucket per path: 100 requests per
   10 s. Session checks run on every page, so under modest load every user
   would get 429s and be signed out. The client address now comes from
   `CF-Connecting-IP`.
2. **Settings → Monitoring crashed for every organization.** The Emailit
   numbers were read outside the organization scope.

### The QA report's items

| Item | Status |
| --- | --- |
| P1 "Preview this lead" never finishes | Fixed: starts the server's preview job and returns at once; model calls time out at 30 s |
| P2 Tokens spent, nothing saved when the request is aborted | Fixed: the job finishes and keeps its work even if the page closes; one preview job per campaign at a time |
| P3 Lead "Previewed", emails "Not previewed" | Fixed: a sample written from older inputs is shown, marked "Outdated sample — preview again" |
| P4, R3 No event date, not a blocker | Fixed: an event or occasion without its date cannot start (one gate for Review and Start sending) |
| P5 Strategy approved without event dates | Covered by the launch gate above; approving the messaging stays allowed |
| R1 "Emails in the sequence: 0" | Fixed: steps and "emails to send (ready leads)" shown separately |
| R2 Duration "—" | Fixed: "Once leads are ready" |
| R4 Sender's time zone, not the campaign's | Fixed: both shown, with a note when they differ (the sender's hours still gate sending) |
| R5 "−3" | Fixed: "Excluded: no recorded permission 3" |
| R6 Estimate $0.000 | Fixed: "Once leads are ready" |
| R7 "Approve and start sending" enabled while Review is blocked | Fixed: disabled by the same gate; the button reads "Review · N to fix" |
| R8 BETTER_AUTH_URL blocker in test mode | Intended, kept: unsubscribe links need the public HTTPS address in test mode too (`scripts/e2e/emailit-launch.ts` asserts it). To launch locally, set `BETTER_AUTH_URL` to an HTTPS tunnel address |
| R9 "IMTEX · IMTEX" | Not reproduced (the suite checks every builder step for it) |
| R10 Email domain differs from company domain | Not changed: a data-quality warning is a product decision |
| A3 Google Workspace on an Emailit-only organization | Fixed where it blocked: Email accounts lists Emailit senders without Google; a new campaign offers the Google pool only when it can send; Sending rules wording is neutral. Pages that are about Google (its connection page, the integrations list) still name it. No new setting was needed: the existing outbound-provider setting and the connected integrations decide |
| UI1, UI2 Step rail cut off, no scroll hint | Fixed: faded edges while it scrolls |
| UI3 Preview footer two rows at 390 px | Fixed: one row (56 px) |
| UI4 No sticky first column on wide tables | Not changed (tables already scroll inside their own wrapper) |
| UI5 Tap targets under 24 px | Fixed outside Lead Discovery (back link, list titles, small links, inputs, checkboxes) |
| UI6 Truncated sender address | Fixed: full address on hover |

### Not changed, worth knowing

- **Lead Discovery** keeps a few 16 px links ("Configure", "Search usage",
  the back link on two pages), as asked: Phase 1 stays unchanged.
- **Every page load makes 2–5 Better Auth session calls**
  (`get-full-organization`, up to 5 on Settings → Teams). This is harmless
  now that each user has their own rate limit, but it is the first thing to
  trim if sign-in traffic grows.
- **Campaign list rows are not links**, so they cannot be opened in a new tab.
- **Members (not admins) see no Emailit senders on New campaign**, because
  the sender list is loaded only for people who manage integrations.
- **The dev database has two orphaned `grid_providers` rows**
  (`baserow-conn-*`, organizations created 20 Dec 2026). An e2e cleanup
  left them. They do not exist in production; left as they are.

## Before the first deploy (you)

In order. Each line points at its section in `deploy-oci.md`.

1. **Make the repository private.** It is public today. → §6
2. **OCI:** check the gateway limits, then upgrade to Pay As You Go if NAT
   is 0. Then create the VCN, the two VMs, the load balancer, Vault, Object
   Storage and Bastion. → §0–§5
3. **Secrets in Vault**, plus the offline record of the backup passphrase,
   `INTEGRATION_CREDENTIALS_KEY`, `BETTER_AUTH_SECRET` and
   `UNSUBSCRIBE_SECRET`, kept outside OCI. → §2, §8
4. **Cloudflare:** a proxied `A` record, Full (strict), an origin certificate
   on the load balancer, and `nsg-lb` limited to Cloudflare's ranges (the
   rate limiter depends on it). → §3, §5
5. **GitHub secrets:** deploy key, Bastion OCIDs, GHCR token,
   `ALERT_EMAIL_TO`, `METRICS_TOKEN`, the eval OpenRouter key. → §6
6. **UptimeRobot** on `/api/health/live`. → §9

## The deploy (with your go-ahead)

1. Open a pull request from `campaign-types-v2` into `main`. CI runs every
   job, including the throwaway staging stack; `required` must be green.
2. Merge, then run `deploy.yml` by hand with the merge commit's SHA. It
   refuses a commit whose `required` check did not pass, migrates, deploys
   by image digest, waits for `/api/health/ready`, and rolls back on failure.
   → §7
3. Moving the existing database: follow §7 "Moving the existing production
   database" (backup, restore on the DB VM, migrate, readiness).
4. After it is live:
   - `curl https://<host>/api/health/ready` shows every check ok;
   - Settings → Monitoring shows the checks;
   - repoint the Emailit and Cal.com webhooks to the new host and send one
     test event each;
   - run `bun run qa` against a staging copy (never production data) if
     anything changed since this report.

## Controlled launch

- Start with one Emailit sender and one campaign in **manual approval** mode,
  a small audience (10–20 leads), and the sender's daily limit at its
  default.
- Watch Settings → Monitoring and the Emailit numbers for the first day:
  accepted, delivered, bounces, complaints, replies stopping sequences.
- Only then raise limits, switch campaigns to automatic, or add senders.
- Emergency stop: `PAUSE_EMAIL_OUTBOUND=true` and `PAUSE_CRM_AUTOSEND=true`
  (§9 "Emergency pause").

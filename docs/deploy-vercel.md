# Deploying on Vercel: requirements

Everything to have ready before AgentSDR goes live on Vercel. Vercel runs the
app the way Netlify does (docs/deploy-netlify.md): as short-lived functions,
with no process that stays alive. The parts that need one always-on process
are listed under "What does not work on Vercel".

## Checklist

| # | Requirement | Where |
| --- | --- | --- |
| 1 | A hosted PostgreSQL 16+ that Vercel can reach over TLS (pooled URL) | §1 |
| 2 | The schema loaded into it, or a copy of the existing data | §1 |
| 3 | A Vercel project on the **Pro** plan for real use (Hobby is non-commercial only, and its cron runs once a day) | §2 |
| 4 | Build settings: Bun install, `bun run build`, Node 24 | §2 |
| 5 | The required environment variables, with the **same three secrets** as the data was written with | §3 |
| 6 | A cron that calls the background pass every minute | §4 |
| 7 | A public HTTPS domain set as `BETTER_AUTH_URL` / `NEXT_PUBLIC_APP_URL` | §3, §5 |
| 8 | Provider webhooks pointed at the new domain (Emailit, Unipile, Cal.com, Calendly, Zernio) | §5 |
| 9 | The V2 agent prompts published in the production organization | §6 |
| 10 | Test mode on for Preview deployments | §3 |

## 1. PostgreSQL

Required: PostgreSQL 16 or newer, reachable from the public internet over TLS
(`src/lib/db.ts` connects with `ssl: "require"` unless `DATABASE_SSL=disable`).

- Use the provider's **pooled** connection string as `DATABASE_URL`, and set
  `DB_POOL_MAX=2`. Each function instance opens its own pool. A server's
  `max_connections` (often 50 on managed plans) is shared by every instance
  and deployment (CLAUDE.md, "The connection pool is a hard constraint").
- Pick a region close to the Vercel function region (Project → Settings →
  Functions → Region). Every page makes several queries, so latency adds up.
- Options: Neon (what the Netlify deployment uses), Supabase, Vercel's Neon
  integration (Storage → Postgres), AWS RDS, or any managed Postgres.
  On a free tier, check the storage cap and whether idle databases are
  suspended or paused (§7).

**Loading the schema**

- **A new database:** run `DATABASE_URL=<direct URL> bun scripts/db/setup.ts` once.
- **Moving existing data:** run `pg_dump --no-owner --no-privileges -Fc` against
  the old database, then `pg_restore --no-owner --no-privileges` into the new
  one. Use the provider's **direct** (non-pooled) host for both.
- **Later schema changes:** run the one-shot scripts in `scripts/` by hand,
  with the database owner's credentials. Nothing migrates at deploy time.

Then check the result with `bun run db:check`, which runs the organization
scope contract.

## 2. Vercel project

1. Import the GitHub repository. The production branch is `main`, and every push to it deploys.
2. **Build settings**
   - Framework: Next.js.
   - Install command: `bun install --frozen-lockfile`.
   - Build command: `bun run build`. This also builds the Call Recorder zip that `/downloads/call-recorder` serves.
   - Node.js version: 24 (`.nvmrc`).

   `next.config.ts` skips the `standalone` output when `VERCEL=1`.
3. **Plan.**
   - **Hobby** is for personal, non-commercial use only. Its cron jobs run at most once a day, which is not enough for the background pass (§4).
   - **Pro** allows commercial use and per-minute cron, and is the plan for running real campaigns.
4. **Deployment Protection.** It must not cover the production domain. Otherwise Vercel's login wall answers webhooks, unsubscribe links and the cron call with its own 401.
5. **Function duration.** `/api/runtime/background-pass` sets `maxDuration = 60`. Longer requests (large imports, long AI drafting) are cut off at the plan's limit.

## 3. Environment variables

Set these in Project → Settings → Environment Variables. Mark the secrets as
**Sensitive**. A change takes effect at the next deployment.

| Variable | Required | Notes |
| --- | --- | --- |
| `DATABASE_URL` | yes | pooled URL from §1 |
| `DB_POOL_MAX` | yes | `2` |
| `BETTER_AUTH_SECRET` | yes | signs sessions; also encrypts the OAuth JWT key |
| `INTEGRATION_CREDENTIALS_KEY` | yes | decrypts every saved integration |
| `UNSUBSCRIBE_SECRET` | yes | signs unsubscribe links |
| `BETTER_AUTH_URL`, `NEXT_PUBLIC_APP_URL` | yes | `https://<your domain>`. Unsubscribe links, Emailit launch and webhooks need public HTTPS |
| `CRON_SECRET` | yes | authorizes the background pass (§4) |
| `BACKGROUND_WORKERS` | recommended | `false`. Vercel is detected automatically (`VERCEL`); set it anyway to be explicit |
| `RESEND_API_KEY`, `AUTH_EMAIL_FROM` | yes for sign-up | verification and invitation mail; without them it is only logged |
| `AUTH_SIGNUP` | no | `invite-only` (default) or `open` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | no | Google sign-in |
| `OUTBOUND_TEST_MODE` | Preview only | set `true` for the **Preview** environment (see below) |
| `OUTBOUND_TEST_RECIPIENTS` | with test mode | the addresses previews may email |
| `EMAILIT_OUTREACH_WEBHOOK_SECRETS`, `OUTREACH_TICK_SECRET`, `CALL_WORKER_SECRET`, `GEMINI_API_KEY` | if used | the features that read them |
| `BASEROW_ALLOWED_ORIGINS` | if used | the https origin of a self-hosted Baserow |
| `PAUSE_*` | no | emergency stops (`.env.example`) |

**The three secrets.** `BETTER_AUTH_SECRET`, `INTEGRATION_CREDENTIALS_KEY` and
`UNSUBSCRIBE_SECRET` must be exactly the values the existing data was written
with. If they are different:

- everyone is signed out;
- every saved integration (Emailit, Unipile, Gmail, OpenRouter and the rest) becomes unreadable;
- old unsubscribe links stop working.

**Test mode on previews.** Vercel builds Preview deployments with
`NODE_ENV=production`, so email test mode is **off** there by default. A
preview that shares the production database could then send real email. For
the Preview environment, either:

- set `OUTBOUND_TEST_MODE=true`, or
- point previews at a separate database.

Platform integrations (Emailit, Unipile, Google Workspace, R2, Cal.com,
Calendly, Langfuse, Baserow, Zernio, OpenRouter) are **not** environment
variables. They are saved per organization in Settings, in the database.

## 4. Background work: the per-minute pass

On a server the app runs its own loops:

- the email send tick;
- WhatsApp campaigns;
- scheduled jobs: daily rollovers, LinkedIn, CRM auto follow-ups, social posting;
- the CRM and grid workers.

On Vercel those loops never start (`src/lib/runtime/backgroundWork.ts`). Without
a replacement, **no campaign email is sent and no follow-up goes out**. The
replacement is one call a minute to the background pass:

```
GET or POST https://<your domain>/api/runtime/background-pass
Authorization: Bearer <CRON_SECRET>
```

A second call in the same minute does nothing, so an extra call is harmless.

- **Vercel Pro:** add a `vercel.json` with
  `{"crons":[{"path":"/api/runtime/background-pass","schedule":"* * * * *"}]}`.
  Vercel Cron sends `Authorization: Bearer $CRON_SECRET` with a GET
  automatically. Do not add this file on Hobby: a per-minute schedule fails
  the deployment there.
- **Hobby, or any plan:** use an external scheduler that can send a header
  every minute, such as cron-job.org, Upstash QStash or a small always-on
  machine running `curl`. GitHub Actions schedules are not suitable: they run
  every 5 minutes at best and are often late.

Check that it runs:

- the cron's own logs;
- Vercel's function logs for `/api/runtime/background-pass`;
- the `scheduled_job_runs` table, which gets one `background-pass` row a minute.

## 5. Domain and webhooks

1. Add the custom domain, or use `<project>.vercel.app`, and set it as `BETTER_AUTH_URL` and `NEXT_PUBLIC_APP_URL`.
2. **Emailit.** Add the webhook `https://<domain>/api/outreach/webhooks/emailit/<organization id>` in Emailit, using the URL shown on the Emailit connection page, and save the signing secret. Review & Launch refuses to start an Emailit campaign until the webhook has delivered at least one event.
3. **Unipile.** Re-save the integration once on the new domain. This re-registers its webhooks there.
4. **Cal.com, Calendly, Zernio.** Point their webhooks at the new domain.
5. **Google sign-in.** Add `https://<domain>/api/auth/callback/google` to the OAuth client.
6. **Before production issues OAuth (MCP) tokens:** delete any `jwks` and `oauth_*` rows a local test created (CLAUDE.md, MCP section).

## 6. After the first deploy

- Sign in and check Settings → Integrations: each saved integration should read as connected. If not, the `INTEGRATION_CREDENTIALS_KEY` is wrong.
- In Agent Workflows, publish these in the production organization. Each V2 agent's fixture test must pass first. Publishing locally does not reach production.
  - Lead research report
  - Campaign email plan
  - First-touch writer
  - Follow-up writer
  - Reply agent
  - Sequence writer
- Open a campaign's Review & Launch page. Every check it lists must pass before Start.
- Send one test email to an address you own before starting a real campaign.

## What does not work on Vercel

Each of these needs one long-lived process. Use the Docker / VPS setup
(docs/deploy-vps.md) if you need them.

- **"Call now" and the rep dialer.** The audio relay lives in memory (`src/lib/calls/repRelay.server.ts`).
- **Cloud calling stations.** `services/call-worker` (Playwright) is its own always-on service on any host.
- **Speed.** Work that ran every 20–30 s in-process now runs once a minute.
- **Per-instance caches.** The 30 s integration and Sending-rules caches and the 60 s Langfuse cache are per function instance. A settings change still lands within those windows.

## 7. Hosting cost: what is actually free

| Host | Free tier (check the provider's page; these change) | Fit for AgentSDR |
| --- | --- | --- |
| **Vercel Hobby** | Free with no time limit. **Non-commercial only.** Cron runs at most once a day | Works with an external per-minute cron (§4), for personal or test use |
| **Netlify Free** | 300 credits a month, a hard cap. Each production deploy costs 15 credits, and the site pauses when credits run out | Already documented (docs/deploy-netlify.md). Frequent deploys and the per-minute pass use up the credits |
| **Cloudflare Workers Free** | 10 ms CPU per request, 3 MB compressed bundle, 100k requests a day | **Does not fit.** This app is far larger than 3 MB, and AI and import routes need far more than 10 ms of CPU |
| **A free always-on VM** (e.g. Oracle Cloud Always Free, Arm) | No time limit (a card is required at sign-up) | **Runs everything,** including the call relay and the in-process loops, with the Docker setup in docs/deploy-vps.md and Postgres in the same compose |

| Free PostgreSQL | Limits |
| --- | --- |
| Neon Free | 1 GB storage per project, 100 compute-hours a month; suspends after 5 min idle (wakes on the next query) |
| Supabase Free | 500 MB per project; **pauses after a week without activity** |
| Postgres in the VM's compose | Limited only by the VM's disk |

No free web host runs this app with **every** feature and no limits. The only
setup that is completely free with no credit cap and no time limit is the
Docker setup on a free always-on VM. On Vercel, the free combination is
Hobby + Neon Free + an external per-minute cron. That is allowed only for
non-commercial use and has none of the always-on features above.

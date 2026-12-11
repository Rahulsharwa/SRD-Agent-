# Deploying on Netlify

AgentSDR was built as one always-on server (the Docker image,
`output: "standalone"`). Netlify runs Next.js as short-lived functions and
keeps no process alive, so two things work differently there:

| On a server (Docker, VPS) | On Netlify |
| --- | --- |
| `src/instrumentation.ts` starts the background loops at boot | loops are off; a **scheduled function** runs one **background pass** a minute |
| bundled or any PostgreSQL | a hosted PostgreSQL reachable from AWS (Neon) |

Moving to a VPS later is docs/deploy-vps.md.

## The background pass

The loops are the outreach send tick, the WhatsApp campaign sender, the AI
calling engine, the scheduled jobs (daily rollovers, LinkedIn outreach, CRM
auto follow-ups, Social auto-post and analytics, history prune), and the CRM
and grid workers. On Netlify every function instance would start its own
copy, and the email and WhatsApp senders have no lock of their own, so they
would send twice. `src/lib/runtime/backgroundWork.ts` turns them off
automatically on Netlify/Lambda, and anywhere `BACKGROUND_WORKERS=false` is set.

Instead, `netlify/functions/background-tick.mts` (schedule `* * * * *`) calls
`POST /api/runtime/background-pass` with `Authorization: Bearer $CRON_SECRET`,
and that runs `src/lib/runtime/backgroundPass.ts`:

- It claims the minute in `scheduled_job_runs` (job `background-pass`). A
  second call in the same minute does nothing, so passes never overlap.
- It runs each engine once, in turn; a failing step does not stop the rest.
- It stops starting new steps after 20 s, inside the scheduled function's
  ~30 s limit. What did not fit runs next minute.
- The scheduled jobs go through `runSchedulerPass`, which uses the same slot
  claims as the loop. `INTERNAL_SCHEDULER=false` still hands them to an
  external cron.

Its results are in the function logs (`netlify logs --function background-tick`)
and in `scheduled_job_runs`. Scheduled functions run only on the published
production deploy.

What the pass cannot replace:

- **"Call now" and the rep dialer** relay audio in memory
  (`src/lib/calls/repRelay.server.ts`) and need one long-lived process. They
  need the VPS.
- **Cloud calling stations** run in `services/call-worker` (Playwright), which
  is its own always-on service whatever hosts the app.
- Ticks that ran every 20–30 s in-process (WhatsApp, AI calling) run once a
  minute.

## 1. Database

A hosted PostgreSQL that AWS us-east-2 can reach. Neon is what this
deployment uses: the **pooled** connection string (`-pooler` host) as
`DATABASE_URL`, with `DB_POOL_MAX=2`, since each function instance opens its
own pool.

- **Fresh database:** `bun scripts/db/setup.ts` against it once.
- **From an existing one:** `pg_dump --no-owner --no-privileges -Fc` and
  `pg_restore --no-owner --no-privileges` (Neon's direct host for both).
- **Schema changes later:** the one-shot scripts in `scripts/`, run with the
  database's owner credentials.

Netlify Database (`@netlify/database`) is provisioned for this site as well,
and `src/lib/db.ts` falls back to its `NETLIFY_DB_URL` when `DATABASE_URL` is
unset. It is not used: Netlify hands out only read-only credentials and takes
writes only as migration files applied at deploy, which does not fit the
`scripts/` migrations.

## 2. Netlify site

1. The site is *agentsdroutreach*. Deploy from a clean checkout of a commit,
   never from a working folder: `.env.local` would otherwise be bundled with
   its local database and dev secrets.
   ```sh
   git worktree add --detach /tmp/agentsdr-deploy HEAD
   cd /tmp/agentsdr-deploy && bun install --frozen-lockfile
   mkdir -p .netlify && cp <repo>/.netlify/state.json .netlify/
   NETLIFY=true npx netlify-cli deploy --prod
   ```
   A git-connected build (Rahulsharwa/SRD-Agent-, `main`) does the same with
   no worktree.
2. Build settings come from `netlify.toml`: `bun run build`, publish `.next`,
   Bun 1.3.14, Node from `.nvmrc`; Netlify detects its Next.js runtime.
3. **Visitor access** (Site configuration → Access & security) must be off.
   Netlify's login wall otherwise answers every request, including webhooks
   and the background pass, with its own 401.

## Environment variables

Set with `netlify env:set NAME value --secret` for secrets. Changes reach the
site at the next deploy.

| Variable | Notes |
| --- | --- |
| `DATABASE_URL` | Neon pooled URL |
| `DB_POOL_MAX` | `2` |
| `BETTER_AUTH_SECRET` | session signing; also encrypts the OAuth JWT key |
| `INTEGRATION_CREDENTIALS_KEY` | decrypts every saved integration; must be the value the data was written with |
| `UNSUBSCRIBE_SECRET` | signs unsubscribe links |
| `BETTER_AUTH_URL`, `NEXT_PUBLIC_APP_URL` | `https://agentsdroutreach.netlify.app` (or the custom domain) |
| `CRON_SECRET` | authorizes the background pass; the scheduled function reads it too |
| `BACKGROUND_WORKERS` | `false` (implied on Netlify; set to be explicit) |
| `RESEND_API_KEY`, `AUTH_EMAIL_FROM` | auth mail (without them, mail is only logged) |
| `AUTH_SIGNUP` | `invite-only` (default) or `open` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | optional Google sign-in |
| `CALL_WORKER_SECRET`, `GEMINI_API_KEY`, `EMAILIT_OUTREACH_WEBHOOK_SECRETS`, `OUTREACH_TICK_SECRET` | if those features are used |
| `BASEROW_ALLOWED_ORIGINS` | a self-hosted Baserow's https origin; Baserow Cloud (api.baserow.io) is always allowed |

Platform integrations (Unipile, Gmail, R2, GoLogin, Cal.com, Langfuse,
Baserow, Zernio) are not environment variables: they are saved per
organization in Settings, encrypted with `INTEGRATION_CREDENTIALS_KEY`.
Re-save Unipile once on a new URL so its webhooks are registered there, and
point Cal.com and Zernio webhooks at the Netlify domain. A Baserow connection
must use an origin Netlify can reach (Baserow Cloud or a public instance),
never `http://localhost:8080`.

## Known limits

- **Function time limits.** A request that runs past Netlify's limit is cut
  off: large imports, long AI drafting, Baserow reads of big tables.
- **Per-instance caches.** The 30 s integration cache, 60 s Langfuse cache and
  Sending-rules cache are per function instance; a change still lands within
  those windows.
- **Work started without waiting for it** (`void promise` after a response),
  such as bulk generation jobs, can be frozen with the function. The pass
  resumes queued and stale generation jobs each minute.

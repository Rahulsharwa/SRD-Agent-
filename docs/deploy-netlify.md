# Deploying on Netlify (web) + a worker container (background)

AgentSDR was built as one always-on server (the Docker image,
`output: "standalone"`). Netlify runs Next.js as short-lived functions, so
the deployment is split in two:

| Part | Where | Runs |
| --- | --- | --- |
| **Web** | Netlify (`netlify.toml`) | pages, `/api/*`, webhooks, the public API, MCP, sign-in |
| **Worker** | the Docker image on any always-on host (Render, Fly, Railway, a VPS) | outreach send tick, WhatsApp campaign sender, AI calling engine, scheduled jobs (LinkedIn outreach, CRM auto follow-ups, Social auto-post and analytics, history prune), grid worker, CRM worker |

Both connect to the **same PostgreSQL** with the **same secrets**.

## Why the in-process loops are off on Netlify

`src/instrumentation.ts` starts the loops above when a server boots. On
Netlify, every function instance would boot its own copy. The email,
WhatsApp and calling senders have no distributed lock, so they would send
twice.

`src/lib/runtime/backgroundWork.ts` therefore turns all of them off:

- **Automatically** on Netlify and other Lambda-based runtimes. This cannot be
  overridden.
- **Explicitly** wherever `BACKGROUND_WORKERS=false` is set.

The worker leaves the variable unset (or `true`), so it runs everything.
Production-only rules (`NODE_ENV=production`) and the `PAUSE_*` switches
still apply on the worker.

## 1. Database

Use a hosted PostgreSQL that both Netlify and the worker can reach, such as
Neon, Supabase, RDS, or the existing production database.

- **Pooling.** Each Netlify function instance opens its own pool. Use the
  provider's **pooled** connection string (PgBouncer, or Neon's `-pooler`
  host) for Netlify, and set `DB_POOL_MAX=2` there. Also check
  `max_connections`; see "The connection pool is a hard constraint" in
  CLAUDE.md.
- **Fresh database.** Run `bun scripts/db/setup.ts` once against it. This is
  the same fresh-install schema the Docker image applies.
- **Existing database.** Run the newer one-shot migrations in `scripts/` that
  it lacks, for example `bun run scripts/create-social-media-tables.ts`.

## 2. Netlify site (web)

1. In the Netlify project (*agentsdroutreach*), connect the GitHub repository
   `Kandid-ai/AgentSDR`, branch `main`. Alternatively, deploy from a checkout
   with `netlify deploy --build --prod` after `netlify login` and
   `netlify link`.
2. Leave the build settings to `netlify.toml`:
   - command: `bun run build`
   - publish directory: `.next`
   - Bun 1.3.14; Node from `.nvmrc`
   - Netlify detects its Next.js runtime itself.
3. Under **Site configuration → Environment variables**, add the variables
   below, scoped to *Builds* and *Functions*.
4. Deploy. Then open `https://<site>/sign-in`. The first account created
   becomes the owner of the initial organization.

## 3. Worker (background)

Run the Docker image (`Dockerfile`, or `ghcr.io/kandid-ai/agentsdr:<tag>`)
with the shared variables below and **without** `BACKGROUND_WORKERS=false`.
`docker-compose.external-db.yml` is the template for an external database.

The worker also serves the app on port 3000, but nobody needs to visit it.
Keep it private if the host allows. Its public URL variables point at the
Netlify site, so the links it puts in emails (unsubscribe, booking) and the
webhooks it registers go to Netlify.

## Environment variables

**Same value on Netlify and on the worker.** These must also match whatever
already encrypted data lives in the database:

| Variable | Notes |
| --- | --- |
| `DATABASE_URL` | Netlify: the pooled URL. Worker: direct or pooled. |
| `DATABASE_SSL` | as your provider requires |
| `BETTER_AUTH_SECRET` | session signing; also encrypts the OAuth JWT key |
| `INTEGRATION_CREDENTIALS_KEY` | decrypts every saved integration; a different value makes them unreadable |
| `UNSUBSCRIBE_SECRET` | signs unsubscribe links |
| `BETTER_AUTH_URL`, `NEXT_PUBLIC_APP_URL` | the Netlify site's https URL, e.g. `https://agentsdroutreach.netlify.app` or your custom domain |
| `RESEND_API_KEY`, `AUTH_EMAIL_FROM` | auth mail (without them, mail is only logged) |
| `AUTH_SIGNUP` | `invite-only` (default) or `open` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | optional Google sign-in; the redirect URI is on the Netlify URL |
| `CRON_SECRET`, `OUTREACH_TICK_SECRET`, `CALL_WORKER_SECRET`, `EMAILIT_OUTREACH_WEBHOOK_SECRETS` | if you use those features |
| `GEMINI_API_KEY` | AI voice agent trial (token mint runs on the web) |
| `APOLLO_API_KEY` | prospecting qualification only |

**Netlify only:**

| Variable | Value |
| --- | --- |
| `BACKGROUND_WORKERS` | `false` (already implied on Netlify; set it anyway, to be explicit) |
| `DB_POOL_MAX` | `2` |

**Worker only:** tuning knobs as needed. Examples are
`OUTREACH_TICK_INTERVAL_MS`, `CRM_WORKER_CONCURRENCY`, `GRID_WORKER_*` and the
`PAUSE_*` switches.

Platform integrations (Unipile, Gmail, R2, GoLogin, Cal.com, Langfuse,
Baserow, Zernio) are **not** environment variables. Connect them in the app's
Settings after the first deploy. Saving Unipile registers its webhooks
against the Netlify URL.

## After the first deploy

- **Webhooks.** Register the Zernio webhook in Settings → Social Media.
  Unipile and Cal.com webhook URLs use the Netlify domain automatically
  (Unipile) or as you paste them (Cal.com).
- **Rotate the Zernio key** that was shared in chat before connecting it.
- **Check the worker.** Its log should show the outreach, WhatsApp and AI
  calling ticks and the scheduler starting. Netlify's function logs should
  show none of them.

## Known limits of the split

- **"Call now" and the rep dialer** relay audio through an in-memory relay
  (`src/lib/calls/repRelay.server.ts`), which needs one long-lived instance.
  On Netlify the two sides of a call can land in different function
  instances, and the relay's long streams outlive function time limits.
  These two features need the relay routes served by the worker, for example
  on a worker subdomain. That is not set up yet.
- **Function time limits.** Netlify cuts off a synchronous function after a
  fixed time: 10 s by default, raisable on paid plans. Slow routes can be cut
  off. Examples are large imports, long AI drafting, and Baserow reads of
  big tables. Work queued to the worker is unaffected.
- **Per-instance caches.** In-memory caches are per function instance: the
  30 s integration cache, the 60 s Langfuse cache, and the Sending-rules
  cache. A change still takes effect within those windows.

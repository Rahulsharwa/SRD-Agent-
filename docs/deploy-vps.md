# Moving to a VPS (SSD Nodes or any Docker host)

Netlify runs the platform until the VPS is ready (docs/deploy-netlify.md). On a
VPS one `docker compose` runs everything that Netlify and the hosted services
run separately:

| Netlify setup | On the VPS |
| --- | --- |
| Netlify functions (web + API) | `app` container, the same Next.js app |
| Scheduled function → `/api/runtime/background-pass` each minute | the app's own in-process loops (`BACKGROUND_WORKERS=true`); nothing calls the pass |
| Hosted PostgreSQL (Neon) | `db` container (postgres:18) |
| Baserow Cloud / local Baserow | `baserow` container |
| Netlify TLS | `caddy` container (Let's Encrypt, automatic) |

The rep call relay ("Call now", the rep dialer) needs one long-lived process.
It does not work on Netlify, and works on the VPS.

## 1. Server

- Ubuntu 24.04, 4 GB RAM or more (Baserow alone wants about 2 GB), 40 GB disk.
- Install Docker Engine and the compose plugin (compose 2.24 or later).
- Open ports 80 and 443. Keep 5432 closed.
- Create DNS A records for two names pointing at the server, e.g.
  `app.example.com` and `baserow.example.com`.

## 2. Code and settings

```sh
git clone <your repo> agentsdr && cd agentsdr
cat > .env <<'EOF'
COMPOSE_FILE=docker-compose.yml:docker-compose.build.yml:docker-compose.vps.yml
APP_DOMAIN=app.example.com
BASEROW_DOMAIN=baserow.example.com
ACME_EMAIL=you@example.com
POSTGRES_PASSWORD=<openssl rand -hex 24>
# The same three values as on Netlify: the copied data is encrypted with them.
BETTER_AUTH_SECRET=...
INTEGRATION_CREDENTIALS_KEY=...
UNSUBSCRIBE_SECRET=...
RESEND_API_KEY=...
AUTH_EMAIL_FROM=AgentSDR <no-reply@example.com>
EOF
chmod 600 .env
```

`BETTER_AUTH_SECRET`, `INTEGRATION_CREDENTIALS_KEY` and `UNSUBSCRIBE_SECRET`
must be the values the data was written with. If they differ, sessions break
and every saved integration becomes unreadable. The app refuses to start on a
public domain while any of them is still a `changeme` placeholder.

## 3. Database

Start only the database, then copy the data in from the hosted one:

```sh
docker compose up -d db
docker compose exec -T -e SRC='<hosted DATABASE_URL>' db \
  sh -c 'pg_dump "$SRC" --no-owner --no-privileges -Fc' > agentsdr.dump
docker compose exec -T db pg_restore -U agentsdr -d agentsdr --no-owner --no-privileges < agentsdr.dump
```

Do the copy during a quiet moment, and turn the Netlify site's sends off first
(`PAUSE_*` switches, or stop the scheduled function), so nothing is written to
the old database after the dump.

## 4. Baserow

In the old Baserow, export each database (workspace → database → Export).
Start the new one (`docker compose up -d baserow caddy`), create the admin
account at `https://<BASEROW_DOMAIN>`, and import the exports. Then, in
the platform's Settings, point the Baserow connections (Imported Leads, Social
Media) at `https://<BASEROW_DOMAIN>` with a token from the new instance.

## 5. Start and switch over

```sh
docker compose up -d --build
docker compose logs -f app      # loops starting, "already initialised"
```

Then:
- Sign in at `https://<APP_DOMAIN>`.
- Re-save the Unipile integration (Settings → LinkedIn/WhatsApp), so its
  webhooks are registered against the new URL.
- Update the Cal.com and Zernio webhook URLs to the new domain.
- Turn the Netlify site off, or point its domain at the VPS.

## Updating

```sh
git pull && docker compose up -d --build
```

New schema changes are the one-shot scripts in `scripts/`. Run them inside the
app container: `docker compose exec app bun run scripts/<name>.ts`.

## Backups

```sh
docker compose exec -T db pg_dump -U agentsdr -Fc agentsdr > backup-$(date +%F).dump
```

Run it nightly from cron and copy the files off the server. Do the same for
Baserow's export, or snapshot the `baserow-data` volume.

# Growth Workspace

A self-hosted, multi-tenant platform for sales development: build lead lists,
reach people on email, LinkedIn and WhatsApp, and work every reply from one
AI-assisted CRM. Each client organization works in its own isolated
workspace, under its own name, logo and colours.

"Growth Workspace" is the neutral default product name. Set `PRODUCT_NAME` to
change it for a deployment, and give each organization its own branding in
**Settings → Organization → Branding**.

## Capabilities

- **Leads and tables.** Import CSV or XLSX, keep custom fields per
  organization, and enrich rows with AI columns and enrichment providers.
- **Lead discovery.** Keyword-driven discovery campaigns that find and
  qualify companies and people.
- **Email outreach.** Campaigns with sequences, merge fields, per-mailbox
  limits and sending hours, campaign priority, and a shared inbox.
- **LinkedIn outreach.** Invitations, messages and follow-ups through
  Unipile.
- **WhatsApp.** Message campaigns, AI and rep-driven calling campaigns,
  cloud calling stations and a Chrome call-recorder extension.
- **AI CRM.** Replies are classified, drafts are written for review,
  follow-ups run on sequences, meetings and referrals are tracked, and the
  Action required queue shows what needs a person.
- **Social media.** Approval, publishing and analytics.
- **Baserow.** Optional sync of leads and CRM data to Baserow workspaces.
- **AI assistants and API.** An MCP server for Claude and other MCP
  clients, and a REST API (`/api/v1`) authenticated with API keys.
- **Observability.** Prompts and traces through an optional Langfuse
  integration per organization.

## Multi-tenancy and white-label branding

Every piece of business data belongs to exactly one organization. Each
request, job and webhook runs inside one organization's scope, and code that
forgets fails closed. Integrations (mail, LinkedIn, WhatsApp, storage, AI
models) are connected and encrypted per organization.

Branding is per organization too:

| Setting | Where it shows |
|---|---|
| Name and display name | Sidebar, page titles, invitation emails |
| Logo and favicon | Sidebar, browser tab |
| Primary and secondary colour | Buttons, accents, invitation emails |
| Website and support email | The sidebar's Help menu |

An organization sees only its own branding. Pages without an organization
(sign-in, sign-up, setup) use the neutral default.

## Get started

You need Docker, or [Bun](https://bun.sh) 1.2+ and PostgreSQL 16+.

**Docker Compose**

```sh
docker compose up -d   # PostgreSQL and the app on :3000
```

Replace the `# CHANGEME` values in `docker-compose.yml` (or a `.env` beside
it) first; `openssl rand -hex 32` makes a secret.

**From source**

```sh
bun install
createdb growth_workspace
cp .env.example .env.local   # set DATABASE_URL, BETTER_AUTH_SECRET, INTEGRATION_CREDENTIALS_KEY
bun run db:setup             # create the schema in the empty database
bun run db:seed:demo         # optional: a fictional demo organization
bun run dev                  # http://localhost:3000
```

Open http://localhost:3000. The setup page creates the first admin account
and organization. Then connect your services in **Settings**.

## Configuration

Environment variables cover only what the app needs before it can read its
database. Everything else is configured per organization, in the app.

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL 16+ connection string |
| `BETTER_AUTH_SECRET` | yes | Signs sessions |
| `BETTER_AUTH_URL` | yes | Public URL, read at runtime |
| `INTEGRATION_CREDENTIALS_KEY` | yes | Encrypts integration credentials (AES-256-GCM) |
| `UNSUBSCRIBE_SECRET` | for email | Signs unsubscribe links |
| `RESEND_API_KEY`, `AUTH_EMAIL_FROM` | in production | Sign-in email through Resend |
| `AUTH_SIGNUP` | no | `invite-only` (default) or `open` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | no | "Continue with Google" |
| `PRODUCT_NAME` | no | Neutral product name (default "Growth Workspace") |
| `NEXT_PUBLIC_DOCS_URL` | no | Your docs site; unset hides documentation links |
| `DB_POOL_MAX` | no | Connection pool size (default 8) |

Every variable is described in [docs/configuration.md](docs/configuration.md).

## Architecture

One Next.js app and one PostgreSQL database: pages, API routes and
background workers run in a single process, with no queue server or Redis.

```
src/app/                 Pages (App Router) and API routes
src/lib/<domain>/        Business logic, schema and queries per domain
src/lib/branding/        Per-organization branding
src/components/          React components, one folder per domain
src/jobs, src/functions  LinkedIn sending engine
src/services/            Unipile API clients
db/                      schema.sql (generated snapshot) and seed.sql
scripts/                 Migration history, audits, database tooling, e2e checks
extensions/whatsapp-recorder/   Chrome extension that dials and records WhatsApp calls
docker/, docker-compose.yml     Self-hosting
docs/                    Documentation source (Mintlify)
```

| Command | What it does |
|---|---|
| `bun run dev` | Start the app at http://localhost:3000 |
| `bun run test` | Unit tests |
| `bun run typecheck` / `bun run lint` | Must pass before every commit |
| `bun run db:setup` / `db:seed:demo` | Create the schema / a fictional demo organization |

Built with Next.js and React, TypeScript, Drizzle ORM, Better Auth, Tailwind
CSS with AlignUI, and Bun.

## Security and responsible use

- Leads, conversations and analytics live in your PostgreSQL; call
  recordings in your own storage bucket, reached only through short-lived
  signed links.
- Every saved API key and token is encrypted with AES-256-GCM.
- An end-to-end suite signs in as a second organization and proves it can
  see, change and count nothing of the first.
- AI drafts wait for a person unless an organization turns on automatic
  sending, and outbound work can be paused instantly.

The platform contacts people on your behalf, so how it is used is your
responsibility. LinkedIn's terms do not allow automation; WhatsApp bans
numbers that send unsolicited bulk messages; cold email is regulated by laws
such as CAN-SPAM, GDPR and CASL; and many places require consent before a
call is recorded. Read [docs/responsible-use.md](docs/responsible-use.md)
before you start. Report vulnerabilities privately; see
[SECURITY.md](SECURITY.md).

## License

Open source under the [MIT License](LICENSE). The [LICENSE](LICENSE) file,
including its copyright notice, is the binding text; keep it in copies you
distribute.

### Acknowledgements

- The sign-in page photograph is by
  [Marek Piwnicki](https://unsplash.com/photos/w4sxddUJ5-0) on Unsplash.
- Built on [Next.js](https://nextjs.org),
  [Drizzle](https://orm.drizzle.team),
  [Better Auth](https://www.better-auth.com),
  [AlignUI](https://www.alignui.com) and
  [Remix Icon](https://remixicon.com).

---
title: "Integrations"
description: "How the platform connects to outside services, where to connect each one, and the technical webhook reference."
icon: "plug"
---

The platform talks to outside services in two ways:

- **Per organization**, connected inside the app and stored encrypted in the
  database. This covers Google Workspace, Emailit, Cal.com,
  OpenRouter, Langfuse and the enrichment providers. Each organization connects its own accounts.
- **Per instance**, configured in the environment: Resend (auth email) and the
  Google OAuth client for "Continue with Google" sign-in. See
  [configuration.md](configuration.md).

## How per-organization integrations work

- **Encrypted at rest.** Credentials are encrypted (AES-256-GCM) with the key in
  `INTEGRATION_CREDENTIALS_KEY` before they are written to the database. Secret
  values are never sent back to the browser. Leave a secret field blank when
  editing to keep the saved value.
- **Verified on save.** Each credential is checked with one live call to the
  provider before it is saved. If the check fails, nothing is stored and the
  form shows the reason.
- **Cached for 30 seconds.** Connected credentials are cached per process, keyed
  by organization and integration, so a change reaches other server instances
  within 30 seconds.
- **No environment fallback.** The keys are never read from environment
  variables. An organization that has not connected a service does not have it.
- **Features switch off when it is missing.** Background jobs skip an
  organization that has not connected the integration, user-facing routes answer
  HTTP 409 (`PlatformNotConnectedError`: "X is not connected, connect it in
  Settings, ..."), and pages show a **Connect** prompt instead of their content.

## Who can manage integrations

Connecting, editing and disconnecting an integration needs the **owner** or
**admin** role. Members use the features but cannot change credentials.

## Where to connect each one

| Integration | What it powers | Where to connect it in the app | Guide |
|---|---|---|---|
| Google Workspace | Email accounts, email campaigns, sending and reading Gmail | Settings, Email, Connection | [Google Workspace](integrations/google-workspace.mdx) |
| Gmail reply sync (Pub/Sub, optional) | Picking up email replies | Same card: the "Gmail Pub/Sub topic" field | [Gmail reply sync](integrations/gmail-reply-sync.mdx) |
| Cal.com (optional) | Turning `{{booking_link}}` in a CRM message into your booking page, and moving the record when a lead books | Settings, Email connection | — |
| OpenRouter | Every AI feature: reply classification and drafts, campaign emails, AI columns | Settings, AI provider | [OpenRouter](integrations/openrouter.mdx) |
| Langfuse (optional) | Editing the AI's prompts (versioned) and tracing every AI call | Settings, AI provider | [Langfuse](integrations/langfuse.mdx) |
| Enrichment providers (17) | Enrichment columns in Tables | Inside Tables: Actions, Add enrichment, Add account | [Enrichment providers](integrations/enrichment-providers.mdx) |
| Resend (per instance) | Verification, password-reset and invitation email | Environment: `RESEND_API_KEY`, `AUTH_EMAIL_FROM` | [Resend](integrations/resend.mdx) |
| Google sign-in (per instance) | The "Continue with Google" button | Environment: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | [Google sign-in](integrations/google-sign-in.mdx) |

One thing is deliberately **not** stored in the database: the HTTP column's
bearer token, read from an environment variable whose name the user chooses; see
[configuration.md](configuration.md#user-named-variables-tables-http-column).

AI assistants (Claude, Claude Code, any MCP client) are not an integration you
connect: they connect to the platform, per person, at `/api/mcp`. See
[AI assistants (MCP)](mcp.mdx).

Google sign-in is unrelated to the Google Workspace integration, which is the
Gmail service account.

## Webhooks reference

Each webhook below is public (it is exempt from sign-in in `src/proxy.ts`) and
checks its own secret or signature, then finds its organization from the data
it carries. Anything that reaches the platform from outside needs a public
HTTPS address: `BETTER_AUTH_URL`.

| Source | URL | How it is verified |
|---|---|---|
| Gmail push (Pub/Sub) | `/api/outreach/webhooks/gmail-watch` | No secret (Pub/Sub push has none): only an address that is one of your connected mailboxes is acted on, and it triggers a fresh read from Gmail; see [Gmail reply sync](integrations/gmail-reply-sync.mdx) |
| Emailit (replies, bounces, complaints) | `/api/outreach/webhooks/emailit/<organization id>` | Emailit's signature, with the secret saved on the sender |
| Cal.com (bookings) | `/api/webhooks/calcom?org=<organization id>` | The `x-cal-signature-256` signature, with the webhook secret saved with the Cal.com integration |

Emailit's webhook is the only path for its replies and bounces, so Review &
Launch refuses an Emailit sender whose webhook has never delivered an event.

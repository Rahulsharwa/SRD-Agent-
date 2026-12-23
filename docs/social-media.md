# Social Media: approval, publishing and analytics

n8n writes social content to a Baserow table. The platform reads it, shows each
post per platform, takes it through client approval, reserves a posting slot,
publishes it through Zernio and stores analytics snapshots.

Baserow stays the source of content and of the review status people see there.
PostgreSQL holds the execution state: dispatches, the idempotency ledger, the
outbox, webhook events and analytics. Nothing in the n8n workflow or the
content columns changes.

Code lives in:

- `src/lib/social/` — logic
- `src/app/api/social/` — routes
- `src/app/api/webhooks/zernio/` — webhook
- `src/components/social/` — UI

## Pages

| Page | Who | What |
| --- | --- | --- |
| Settings → Social Media (`/settings/social-media`) | owners, admins | Baserow URL + token, content table and field mapping (validated), Zernio key, webhook registration, social accounts (Connect, Test, Reconnect, Disconnect, default) |
| Social Media → Posts (`/social/posts`) | members | Per-platform previews, Approve / Request changes / Reject with feedback, destination accounts, dispatches (Publish now, Retry, Cancel, change account) |
| Social Media → Schedule & Auto Post (`/social/schedule`) | members see, admins change | Daily slots, time zone (default `Asia/Kolkata`), Auto Post (off by default), reserved slots |
| Analytics → Social (`/analytics/social`) | members | Latest snapshot per post, per-platform totals, last refreshed; metrics a platform does not report are shown as n/a |

Settings, accounts and the schedule need `integrations: ["manage"]` (owner or
admin). Any member may review, publish and retry.

## Baserow mapping

Each role points at a Baserow column **by name**
(`src/lib/social/mapping.ts`, `DEFAULT_MAPPING`). The defaults are the headers
of the uploaded `Social_Assets` table:

| Role | Column |
| --- | --- |
| Asset ID / Title / Campaign | `Asset ID` / `Content Title` / `Content Campaign` |
| Instagram caption / hashtags / CTA / media | `Insta Caption` / `Insta Hashtags` / `Insta CTA` / `Image / Video File` |
| LinkedIn | `LinkedIn caption` / `LinkedIn hashtag` / `LinkedIn CPT` / `LinkedIn image file` |
| Google Business Profile | `GBP caption` / `GBP hashtag` / `GBP CTA` / `GBP image file` |
| X | `X caption` / `X hashtag` / `X CTA` / `X image file` |

The platform does not read the prompt, format, version, status or keyword columns.

How content is read:

- **Targets.** A platform is a target when its caption is filled. If a
  target-platform field is mapped, the platforms it lists are the targets.
- **Text.** The post text is the caption, then the CTA, then the hashtags,
  separated by blank lines.
- **Media.** Media are the https file URLs in the mapped file field. Files of
  an unknown type are skipped.

**Add these review columns in Baserow.** They are not in the uploaded table.
You can also map existing columns instead.

| Role | Default column | Type |
| --- | --- | --- |
| Approval status | `Approval Status` | single select (Waiting Approval, Approved, Changes Requested, Rejected) or text |
| Feedback | `Approval Feedback` | long text |
| Approver | `Approved By` | text |
| Approval time | `Approved At` | date with time, or text |
| Content updated time | `Content Updated At` | date with time, or text |
| Publish status roll-up | `Publish Status` | text (e.g. "Published 3 · Failed 1") |

**Optional dispatch table.** A second Baserow table can hold one row per
dispatch. The platform finds each row by `Dispatch ID` and updates it in place. It
needs these columns:

- Dispatch ID, Asset ID, Content Record ID, Platform, Account ID
- Approved At, Scheduled For
- Publish Status, Zernio Post ID, Platform Post ID, Published At, Post URL
- Last Error, Retry Count, Last Attempt At

**Validation.** `validateMapping` runs when the mapping is saved and on Test
connection. It refuses:

- missing columns
- columns of the wrong type
- review fields that are read-only (formula or lookup)
- review fields that are also mapped as content fields
- single-select status fields without the needed options

**Writes stay off until the mapping validates**
(`social_settings.writes_enabled`). While writes are off, approval is refused.

## Approval is bound to a revision

`contentRevision` is a SHA-256 of everything publishable on the row: targets,
captions, hashtags, CTAs and media. Approving stores that revision.

The platform re-reads the row on the Posts page and before every publish. If the
revision has changed:

- The review goes back to Waiting Approval.
- `Content Updated At` is written.
- The row's dispatches go back to Waiting Approval and release their slots.

Publishing also refuses to send a row that changed after approval. Only
approved dispatches are ever scheduled or sent.

## Dispatches and slots

There is one dispatch per (record, platform, account), enforced by
`social_dispatches_combo_uq`. Approval creates or updates the dispatches, and
cancels any for accounts that are no longer selected.

Each dispatch takes the next free slot for **its own account**:

- **No double booking.** A partial unique index on
  `(organization_id, social_account_id, scheduled_for)`, over scheduled and
  publishing rows, makes it impossible. If two approvals collide, the approval
  transaction retries.
- **Time zone.** Slots are wall-clock times in the schedule's time zone
  (`src/lib/social/schedule.ts`, built on `src/lib/scheduler/slots.ts`).
- **Daylight saving.** A slot that falls in a DST gap moves forward. A slot in
  a repeated hour takes its first occurrence.
- **Search horizon.** The search for a free slot covers 120 days.

Statuses: Waiting Approval, Scheduled, Publishing, Published, Failed,
Cancelled.

**Auto Post.**

- **Off (the default).** A scheduled dispatch goes out only when someone
  presses Publish now.
- **On.** The `social-publishing` job publishes due dispatches. It runs every
  minute in production only, and `PAUSE_SOCIAL_PUBLISHING=true` stops it.

## Publishing without duplicates (`publisher.server.ts`)

1. **Pre-flight.** Re-read the Baserow row, then check the approval, the
   account and the platform's requirements. If Baserow is unreachable, the
   dispatch waits 5 minutes and no attempt is counted.
2. **Claim.** A conditional UPDATE sets the dispatch to Publishing with a
   5-minute lease. It only succeeds if the status and revision still match
   and the slot is due, so a second worker cannot claim the same dispatch.
3. **Call Zernio.**
   - Every create sends `Idempotency-Key`, set to the dispatch's key. The key
     is renewed only when the revision of a not-yet-posted dispatch changes.
   - Once a Zernio post ID is known, a retry uses `POST /v1/posts/{id}/retry`
     and never creates a new post.
   - A 409 duplicate that carries `existingPostId` adopts that existing post.
4. **Settle.** The dispatch ends as published, failed (definitive or not), or
   pending. Pending means Zernio is still publishing, and the dispatch is
   checked again after the lease.

**Lost responses.** A lost response is recorded as a non-definitive failure.
Retrying it with the same key returns the original post, which is safe inside
Zernio's 24-hour idempotency window. After 23 hours, a dispatch with no known
post ID is not retried blindly.

**Automatic retries.** Transient and platform errors are retried
automatically, up to 3 times with backoff. Retry is also available by hand.

## Baserow outbox (`outbox.server.ts`)

Every state change enqueues one pending `social_outbox` row per target: the
content row's review fields, and each dispatch row.

- **Current state.** Each flush pushes the current state at the moment it
  sends, not the state at the time of the change.
- **Retries.** Rows are leased while sending. On failure they back off for up
  to 1 hour and are never given up.
- **Gated.** Nothing is sent while writes are off.

A Baserow outage therefore delays the mirror but never loses a job.
Publishing never waits on the mirror, so an outage cannot cause a second post
either.

## Zernio contract (API v1, docs.zernio.com)

| Use | Call |
| --- | --- |
| Verify key | `GET /v1/profiles` |
| Accounts | `GET /v1/accounts`, `GET /v1/accounts/health` (Test, read-only), `DELETE /v1/accounts/{id}` (Disconnect) |
| Connect / Reconnect | `GET /v1/connect/{platform}` returns `authUrl`; the callback re-lists accounts to confirm |
| Publish | `POST /v1/posts` (one platform with `accountId`, `publishNow: true`, `Idempotency-Key`) |
| Status / retry | `GET /v1/posts/{id}`, `POST /v1/posts/{id}/retry` |
| Analytics | `GET /v1/analytics?postId=` |
| Webhook registration | `POST /v1/webhooks/settings` |

Requests use the key as a Bearer token against `https://api.zernio.com`.
Responses 4xx other than 408 and 429 count as definitive failures; network
errors and 5xx do not.

**Zernio ends API v1 support on 7 March 2027.** The client is isolated in
`src/lib/social/zernio.ts` to make the move to v2 easier.

**Platforms.** The Zernio IDs are instagram, tiktok, facebook, youtube,
linkedin, twitter (X), threads, googlebusiness and pinterest.

- **TikTok publishing is unavailable.** Zernio needs per-post creator consent
  settings that the platform does not collect yet.
- **Pinterest publishing is unavailable.** Pinterest pins need a board, and
  board selection is not built.
- Both can still be connected; the UI shows publishing as unavailable.
- **Media rules.** Instagram and Pinterest need an image or video; TikTok and
  YouTube need a video.
- **YouTube** posts carry the content title.

### Webhook

The endpoint is `/api/webhooks/zernio?org=<organization id>`. It is public in
`proxy.ts`, for exactly that path only.

- **Signature.** Each delivery must carry `X-Zernio-Signature`: the hex
  HMAC-SHA256 of the raw body, keyed with that organization's own secret. It
  is compared in constant time.
- **No secret, no delivery.** If the organization has no secret saved, every
  delivery is refused.
- **Deduplication.** Verified events are stored once, unique on organization
  plus the event ID.
- **Asynchronous.** The endpoint answers immediately and processes the event
  after the response. The job also processes any stored events.
- **Registration.** Registration refuses http and localhost addresses.
  Production needs the public HTTPS deployment URL.
- **Fallback.** Locally, or whenever a webhook is missed, the publishing job
  polls Zernio for every dispatch still in Publishing.

## Analytics

The `social-analytics` job runs hourly in production only. It snapshots each
post published in the last 90 days, at most once every 6 hours per post.
Refresh now does the same on demand.

Each snapshot (`social_analytics_snapshots`) stores:

- the organization, dispatch, account, Zernio post ID and platform post ID
- likes, comments, views, reach, impressions, shares, saves and clicks
- the raw response and the time it was taken

A metric the platform does not report is stored as null and listed in
`unavailable`, never as 0. The per-platform list comes from Zernio's table
(`PLATFORMS[*].metrics`). Google Business Profile reports no metrics at all.

The analytics page joins snapshots to the Baserow row by record ID, so it
shows the row's current title.

## Security

- **Credential storage.** Credentials are stored per organization in
  `grid_providers` (`social-baserow`, `social-zernio`). They are encrypted
  with `INTEGRATION_CREDENTIALS_KEY` in `grid_provider_credentials`, never
  read from env.
- **Browser and logs.** The browser only ever sees masked hints, such as
  `sk_…ab12`. Provider errors go through `safeMessage`, which redacts keys,
  tokens, bearer headers and secrets in query strings.
- **Baserow origins** are allow-listed: api.baserow.io (the default),
  `BASEROW_LOCAL_ORIGIN` only when set, and `BASEROW_ALLOWED_ORIGINS`. Media URLs must be
  https.
- **Connect state** is HMAC-signed with `BETTER_AUTH_SECRET`, bound to the
  organization, and expires after 15 minutes.
- **Isolation.** Every query is scoped to the organization (`inOrg`). Asking
  for another organization's dispatch, account or review returns 404.
- **Rotate the Zernio key that was shared in chat** before connecting a live
  account. Enter the replacement only in Settings → Social Media.

## Migration

Run `bun run scripts/create-social-media-tables.ts`. It is idempotent
(`IF NOT EXISTS`) and creates seven tables:

- `social_settings`
- `social_accounts`
- `social_reviews`
- `social_dispatches`
- `social_outbox`
- `social_webhook_events`
- `social_analytics_snapshots`

All seven are organization-scoped, classified in `src/lib/tenancy/registry.ts`
and listed in `OWNED_TABLES`.

## Verification

- `bun test --conditions=react-server src/lib/social` covers mapping,
  revisions, validation, DST slots, payloads, retry rules, signatures,
  analytics, redaction, and the Zernio transport against a mocked fetch.
- `bun run --conditions=react-server scripts/e2e/social-media.ts` runs the
  acceptance criteria end to end on real local Postgres, with two
  organizations. Baserow and Zernio are fakes, and global fetch is blocked.
- `scripts/e2e/social-ui.ts` loads every page and API from a local dev server
  with fixture data, and can take headless screenshots. Its header explains
  how to start that server.

No test reaches Baserow, Zernio or any platform.

## Limitations

- TikTok and Pinterest publishing are shown as unavailable (see above).
- Up to 500 Baserow rows are listed.
- Media must already be at public https URLs, as Baserow's file URLs are.
  Nothing is re-uploaded.
- Approval is per row: changing any platform's content withdraws the whole
  row's approval.
- The live connect, publish and webhook flows need a real, rotated Zernio key
  and the public HTTPS deployment. They have not been run.

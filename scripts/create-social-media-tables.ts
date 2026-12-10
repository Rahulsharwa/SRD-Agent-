/**
 * Social Media approval, publishing and analytics (src/lib/social/,
 * docs/social-media.md). Matches src/lib/social/schema.ts and
 * src/lib/tenancy/registry.ts (all seven tables scoped).
 *
 * Run with:  bun run scripts/create-social-media-tables.ts
 *
 * Additive and re-runnable: every statement is guarded. Nothing here touches
 * Baserow: the content table and its columns stay n8n's.
 */
import { Client } from "pg";

const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS social_settings (
     organization_id uuid PRIMARY KEY REFERENCES organizations(id),
     baserow_table_id integer,
     mapping jsonb,
     mapping_check jsonb,
     writes_enabled boolean NOT NULL DEFAULT false,
     schedule jsonb,
     zernio_profile_id text,
     updated_by text,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS social_accounts (
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     organization_id uuid NOT NULL REFERENCES organizations(id),
     platform text NOT NULL,
     zernio_account_id text NOT NULL,
     zernio_profile_id text,
     username text,
     display_name text,
     status text NOT NULL DEFAULT 'unknown',
     is_default boolean NOT NULL DEFAULT false,
     last_checked_at timestamptz,
     last_check_message text,
     connected_at timestamptz NOT NULL DEFAULT now(),
     disconnected_at timestamptz,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS social_accounts_org_zernio_uq ON social_accounts (organization_id, zernio_account_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS social_accounts_org_default_uq ON social_accounts (organization_id, platform) WHERE is_default AND disconnected_at IS NULL`,
  `CREATE TABLE IF NOT EXISTS social_reviews (
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     organization_id uuid NOT NULL REFERENCES organizations(id),
     table_id integer NOT NULL,
     record_id integer NOT NULL,
     status text NOT NULL,
     revision text NOT NULL,
     feedback text,
     reviewer_user_id text,
     reviewer_name text,
     reviewed_at timestamptz,
     content_updated_at timestamptz,
     invalidated boolean NOT NULL DEFAULT false,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS social_reviews_org_record_uq ON social_reviews (organization_id, table_id, record_id)`,
  `CREATE TABLE IF NOT EXISTS social_dispatches (
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     organization_id uuid NOT NULL REFERENCES organizations(id),
     table_id integer NOT NULL,
     record_id integer NOT NULL,
     asset_id text NOT NULL,
     platform text NOT NULL,
     social_account_id uuid NOT NULL REFERENCES social_accounts(id),
     status text NOT NULL,
     revision text NOT NULL,
     snapshot jsonb NOT NULL,
     approved_at timestamptz,
     scheduled_for timestamptz,
     idempotency_key uuid NOT NULL DEFAULT gen_random_uuid(),
     first_attempt_at timestamptz,
     zernio_post_id text,
     platform_post_id text,
     post_url text,
     published_at timestamptz,
     last_error text,
     last_error_category text,
     last_failure_definitive boolean NOT NULL DEFAULT false,
     retry_count integer NOT NULL DEFAULT 0,
     attempt_count integer NOT NULL DEFAULT 0,
     last_attempt_at timestamptz,
     next_attempt_at timestamptz,
     locked_until timestamptz,
     baserow_row_id integer,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT social_dispatches_status_ck CHECK (status IN ('waiting_approval', 'scheduled', 'publishing', 'published', 'failed', 'cancelled'))
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS social_dispatches_combo_uq ON social_dispatches (organization_id, table_id, record_id, platform, social_account_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS social_dispatches_account_slot_uq ON social_dispatches (organization_id, social_account_id, scheduled_for) WHERE status IN ('scheduled', 'publishing')`,
  `CREATE UNIQUE INDEX IF NOT EXISTS social_dispatches_org_post_uq ON social_dispatches (organization_id, zernio_post_id) WHERE zernio_post_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS social_dispatches_due_idx ON social_dispatches (organization_id, status, scheduled_for)`,
  `CREATE TABLE IF NOT EXISTS social_outbox (
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     organization_id uuid NOT NULL REFERENCES organizations(id),
     kind text NOT NULL,
     target text NOT NULL,
     status text NOT NULL DEFAULT 'pending',
     attempts integer NOT NULL DEFAULT 0,
     next_attempt_at timestamptz NOT NULL DEFAULT now(),
     last_error text,
     created_at timestamptz NOT NULL DEFAULT now(),
     done_at timestamptz
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS social_outbox_pending_uq ON social_outbox (organization_id, kind, target) WHERE status = 'pending'`,
  `CREATE INDEX IF NOT EXISTS social_outbox_due_idx ON social_outbox (organization_id, status, next_attempt_at)`,
  `CREATE TABLE IF NOT EXISTS social_webhook_events (
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     organization_id uuid NOT NULL REFERENCES organizations(id),
     provider_event_id text NOT NULL,
     event text NOT NULL,
     payload jsonb NOT NULL,
     status text NOT NULL DEFAULT 'received',
     attempts integer NOT NULL DEFAULT 0,
     error text,
     received_at timestamptz NOT NULL DEFAULT now(),
     processed_at timestamptz
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS social_webhook_events_org_event_uq ON social_webhook_events (organization_id, provider_event_id)`,
  `CREATE TABLE IF NOT EXISTS social_analytics_snapshots (
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     organization_id uuid NOT NULL REFERENCES organizations(id),
     dispatch_id uuid NOT NULL REFERENCES social_dispatches(id),
     social_account_id uuid NOT NULL REFERENCES social_accounts(id),
     table_id integer NOT NULL,
     record_id integer NOT NULL,
     platform text NOT NULL,
     zernio_post_id text NOT NULL,
     platform_post_id text,
     metrics jsonb NOT NULL,
     unavailable jsonb NOT NULL,
     provider_synced_at timestamptz,
     raw jsonb,
     fetched_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS social_analytics_org_dispatch_idx ON social_analytics_snapshots (organization_id, dispatch_id, fetched_at)`,
];

const TABLES = ["social_settings", "social_accounts", "social_reviews", "social_dispatches", "social_outbox", "social_webhook_events", "social_analytics_snapshots"];

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set — check .env.local");
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    await client.query("SET lock_timeout = '5s'");
    await client.query("SET statement_timeout = '2min'");
    for (const statement of STATEMENTS) await client.query(statement);
    for (const table of TABLES) {
      const { rows } = await client.query<{ present: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS present`, [`public.${table}`]);
      console.log(`${table} ${rows[0]?.present ? "present" : "MISSING"}`);
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

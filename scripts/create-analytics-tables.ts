/**
 * Phase 10 of docs/baserow-cloud/plan.md (§3.7): analytics.
 *
 *   DATABASE_URL=… bun run scripts/create-analytics-tables.ts            apply
 *   DATABASE_URL=… bun run scripts/create-analytics-tables.ts --rollback drop
 *
 *  - `email_events`: one row per provider event (delivered, opened, clicked,
 *    bounced, complained, unsubscribed, replied), unique per (organization,
 *    provider, provider event id), so a redelivered webhook adds nothing.
 *    Machine opens are flagged, not dropped.
 *  - `email_engagement`: one row per email. Its "first … at" values only
 *    ever move earlier (LEAST); unique opens and clicks come from them, never
 *    from counting events. Backfilled from outreach_emails.emailit_opened_at /
 *    emailit_clicked_at.
 *  - `campaign_daily_metrics`: (organization, campaign, channel, day in the
 *    organization's time zone) unique. Rebuildable from the sources at any
 *    time (src/lib/analytics/metrics.server.ts); nothing here is the only copy.
 *  - `api_usage_daily`: api_usage_events rolled up per (day, provider,
 *    action) for the API Usage table.
 *  - Baserow: version bump and enqueue triggers on both roll-ups (Daily
 *    Analytics, API Usage; push-only), keyed `daily:<campaign>:<channel>:<day>`
 *    and `usage:<provider>:<action>:<day>`. Nothing is queued unless an admin
 *    switched the Campaigns & Analytics sync on.
 *
 * Idempotent (IF NOT EXISTS / OR REPLACE). Rollback drops what this added;
 * every row in it can be rebuilt from its sources. Baserow is not touched.
 */
import { Client } from "pg";

const EVENT_TYPES = ["delivered", "opened", "clicked", "bounced", "complained", "unsubscribed", "replied"];

const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS email_events (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     email_id uuid NOT NULL REFERENCES outreach_emails(id) ON DELETE CASCADE,
     campaign_id uuid NOT NULL,
     channel text NOT NULL DEFAULT 'email',
     provider text NOT NULL,
     provider_event_id text NOT NULL,
     type text NOT NULL CHECK (type IN (${EVENT_TYPES.map((t) => `'${t}'`).join(", ")})),
     machine boolean NOT NULL DEFAULT false,
     occurred_at timestamptz NOT NULL,
     received_at timestamptz NOT NULL DEFAULT now(),
     metadata jsonb NOT NULL DEFAULT '{}'::jsonb
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS email_events_org_provider_event_uq ON email_events (organization_id, provider, provider_event_id)`,
  `CREATE INDEX IF NOT EXISTS email_events_org_campaign_occurred_idx ON email_events (organization_id, campaign_id, occurred_at)`,
  `CREATE INDEX IF NOT EXISTS email_events_email_idx ON email_events (email_id)`,

  `CREATE TABLE IF NOT EXISTS email_engagement (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     email_id uuid PRIMARY KEY REFERENCES outreach_emails(id) ON DELETE CASCADE,
     campaign_id uuid NOT NULL,
     first_delivered_at timestamptz,
     first_opened_at timestamptz,
     first_clicked_at timestamptz,
     first_replied_at timestamptz,
     open_count integer NOT NULL DEFAULT 0,
     click_count integer NOT NULL DEFAULT 0,
     machine_open_count integer NOT NULL DEFAULT 0,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS email_engagement_org_email_uq ON email_engagement (organization_id, email_id)`,
  `CREATE INDEX IF NOT EXISTS email_engagement_org_campaign_idx ON email_engagement (organization_id, campaign_id)`,

  `CREATE TABLE IF NOT EXISTS campaign_daily_metrics (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     campaign_id uuid NOT NULL REFERENCES outreach_campaigns(id) ON DELETE CASCADE,
     channel text NOT NULL DEFAULT 'email' CHECK (channel IN ('email', 'linkedin', 'whatsapp', 'calling', 'social')),
     day date NOT NULL,
     sent integer NOT NULL DEFAULT 0,
     delivered integer NOT NULL DEFAULT 0,
     unique_opens integer NOT NULL DEFAULT 0,
     unique_clicks integer NOT NULL DEFAULT 0,
     replies integer NOT NULL DEFAULT 0,
     positive_replies integer NOT NULL DEFAULT 0,
     bounces integer NOT NULL DEFAULT 0,
     unsubscribes integer NOT NULL DEFAULT 0,
     meetings integer NOT NULL DEFAULT 0,
     version bigint NOT NULL DEFAULT 1,
     computed_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS campaign_daily_metrics_org_campaign_channel_day_uq ON campaign_daily_metrics (organization_id, campaign_id, channel, day)`,
  `CREATE INDEX IF NOT EXISTS campaign_daily_metrics_org_day_idx ON campaign_daily_metrics (organization_id, day)`,

  `CREATE TABLE IF NOT EXISTS api_usage_daily (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     day date NOT NULL,
     provider text NOT NULL,
     action text NOT NULL,
     requests integer NOT NULL DEFAULT 0,
     errors integer NOT NULL DEFAULT 0,
     cost_usd numeric(20, 6) NOT NULL DEFAULT 0,
     version bigint NOT NULL DEFAULT 1,
     computed_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS api_usage_daily_org_day_provider_action_uq ON api_usage_daily (organization_id, day, provider, action)`,

  // Backfill engagement from what the Emailit worker already wrote.
  `INSERT INTO email_engagement (organization_id, email_id, campaign_id, first_opened_at, first_clicked_at, open_count, click_count)
   SELECT c.organization_id, e.id, c.id, e.emailit_opened_at, e.emailit_clicked_at,
          (e.emailit_opened_at IS NOT NULL)::int, (e.emailit_clicked_at IS NOT NULL)::int
     FROM outreach_emails e JOIN outreach_leads l ON l.id = e.lead_id JOIN outreach_campaigns c ON c.id = l.campaign_id
    WHERE e.emailit_opened_at IS NOT NULL OR e.emailit_clicked_at IS NOT NULL
   ON CONFLICT (email_id) DO UPDATE SET
     first_opened_at = LEAST(email_engagement.first_opened_at, EXCLUDED.first_opened_at),
     first_clicked_at = LEAST(email_engagement.first_clicked_at, EXCLUDED.first_clicked_at)`,

  // Baserow: versions and the outbox (push-only roll-ups with deterministic keys).
  `DROP TRIGGER IF EXISTS campaign_daily_metrics_baserow_version ON campaign_daily_metrics`,
  `CREATE TRIGGER campaign_daily_metrics_baserow_version BEFORE UPDATE ON campaign_daily_metrics FOR EACH ROW EXECUTE FUNCTION baserow_bump_version()`,
  `DROP TRIGGER IF EXISTS api_usage_daily_baserow_version ON api_usage_daily`,
  `CREATE TRIGGER api_usage_daily_baserow_version BEFORE UPDATE ON api_usage_daily FOR EACH ROW EXECUTE FUNCTION baserow_bump_version()`,
  `CREATE OR REPLACE FUNCTION campaign_daily_metrics_baserow_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$
   DECLARE r campaign_daily_metrics%ROWTYPE;
   BEGIN
     IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
     IF TG_OP = 'UPDATE' AND NEW.version = OLD.version THEN RETURN NULL; END IF;
     PERFORM baserow_enqueue(r.organization_id, 'daily_analytics', 'campaigns',
       'daily:' || r.campaign_id || ':' || r.channel || ':' || to_char(r.day, 'YYYY-MM-DD'),
       CASE WHEN TG_OP = 'DELETE' THEN r.version + 1 ELSE r.version END,
       CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END);
     RETURN NULL;
   END $$`,
  `DROP TRIGGER IF EXISTS campaign_daily_metrics_baserow_enqueue ON campaign_daily_metrics`,
  `CREATE TRIGGER campaign_daily_metrics_baserow_enqueue AFTER INSERT OR UPDATE OR DELETE ON campaign_daily_metrics FOR EACH ROW EXECUTE FUNCTION campaign_daily_metrics_baserow_enqueue()`,
  `CREATE OR REPLACE FUNCTION api_usage_daily_baserow_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$
   DECLARE r api_usage_daily%ROWTYPE;
   BEGIN
     IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
     IF TG_OP = 'UPDATE' AND NEW.version = OLD.version THEN RETURN NULL; END IF;
     PERFORM baserow_enqueue(r.organization_id, 'api_usage', 'campaigns',
       'usage:' || r.provider || ':' || r.action || ':' || to_char(r.day, 'YYYY-MM-DD'),
       CASE WHEN TG_OP = 'DELETE' THEN r.version + 1 ELSE r.version END,
       CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END);
     RETURN NULL;
   END $$`,
  `DROP TRIGGER IF EXISTS api_usage_daily_baserow_enqueue ON api_usage_daily`,
  `CREATE TRIGGER api_usage_daily_baserow_enqueue AFTER INSERT OR UPDATE OR DELETE ON api_usage_daily FOR EACH ROW EXECUTE FUNCTION api_usage_daily_baserow_enqueue()`,
];

const ROLLBACK = [
  `DROP TABLE IF EXISTS api_usage_daily`,
  `DROP TABLE IF EXISTS campaign_daily_metrics`,
  `DROP TABLE IF EXISTS email_engagement`,
  `DROP TABLE IF EXISTS email_events`,
  `DROP FUNCTION IF EXISTS campaign_daily_metrics_baserow_enqueue()`,
  `DROP FUNCTION IF EXISTS api_usage_daily_baserow_enqueue()`,
];

const TABLES = ["email_events", "email_engagement", "campaign_daily_metrics", "api_usage_daily"];

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === "disable" ? false : /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    await client.query("SET lock_timeout = '5s'");
    await client.query("SET statement_timeout = '5min'");
    const rollback = process.argv.includes("--rollback");
    await client.query("BEGIN");
    try {
      for (const statement of rollback ? ROLLBACK : STATEMENTS) await client.query(statement);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
    for (const table of TABLES) {
      const { rows } = await client.query<{ present: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS present`, [`public.${table}`]);
      if (!rows[0]?.present) { console.log(`${table} absent`); continue; }
      const count = await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`);
      console.log(`${table} ${count.rows[0].n} rows`);
    }
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

/**
 * The lead pipeline behind AI Keyword Discovery: each person phase 1 found
 * moves through Enrichment (SignalHire), Email verification (EmailVerify),
 * Research and CRM + Baserow sync, one lead at a time
 * (src/lib/discovery/pipeline/). Matches src/lib/discovery/pipeline/schema.ts
 * and the pipeline columns in src/lib/discovery/schema.ts.
 *
 * Run with:  bun run scripts/create-discovery-leads.ts
 *
 * Re-runnable: every statement is guarded.
 */
import { Client } from "pg";

const statements = [
  `CREATE TABLE IF NOT EXISTS discovery_leads (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL REFERENCES organizations(id),
    campaign_id uuid NOT NULL,
    execution_id uuid,
    person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    linkedin_url text NOT NULL,
    stage text NOT NULL DEFAULT 'enrich',
    stop_reason text,
    enrich_status text NOT NULL DEFAULT 'pending',
    verify_status text NOT NULL DEFAULT 'pending',
    research_status text NOT NULL DEFAULT 'pending',
    sync_status text NOT NULL DEFAULT 'pending',
    enrichment jsonb,
    enriched_at timestamptz,
    credits_left integer,
    email_checks jsonb NOT NULL DEFAULT '[]',
    outreach_email text,
    verified_at timestamptz,
    researched_at timestamptz,
    crm_record_id uuid,
    baserow_row_id integer,
    synced_at timestamptz,
    last_error text,
    attempts integer NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    lease_until timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT discovery_leads_campaign_fkey FOREIGN KEY (organization_id, campaign_id)
      REFERENCES discovery_campaigns (organization_id, id) ON DELETE CASCADE,
    CONSTRAINT discovery_leads_person_uq UNIQUE (organization_id, campaign_id, person_id),
    CONSTRAINT discovery_leads_stage_ck CHECK (stage IN ('enrich','verify','research','sync','done','stopped'))
  )`,
  `CREATE INDEX IF NOT EXISTS discovery_leads_queue_idx ON discovery_leads (organization_id, campaign_id, stage, next_attempt_at, created_at)
    WHERE stage NOT IN ('done','stopped')`,
  `CREATE INDEX IF NOT EXISTS discovery_leads_campaign_idx ON discovery_leads (organization_id, campaign_id, created_at)`,
  `ALTER TABLE discovery_campaigns ADD COLUMN IF NOT EXISTS pipeline_paused boolean NOT NULL DEFAULT false`,
  `ALTER TABLE discovery_campaigns ADD COLUMN IF NOT EXISTS pipeline_note text`,
  // Per-phase switches ({"enrich": false, ...}); a phase that is off holds its leads. Missing key = on.
  `ALTER TABLE discovery_campaigns ADD COLUMN IF NOT EXISTS pipeline_phases jsonb NOT NULL DEFAULT '{}'`,
];

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set — check .env.local");
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    await client.query("SET lock_timeout = '5s'");
    await client.query("BEGIN");
    for (const statement of statements) await client.query(statement);
    await client.query("COMMIT");
    const { rows } = await client.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns
      WHERE table_name = 'discovery_leads' ORDER BY ordinal_position`);
    console.log("discovery_leads columns:", rows.map((row) => row.column_name).join(", "));
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

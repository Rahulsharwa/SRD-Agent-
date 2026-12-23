/**
 * Lead Discovery → Baserow (docs/baserow-cloud/lead-discovery-sync.md). Builds on
 * scripts/create-baserow-sync-tables.ts (baserow_enqueue, baserow_bump_version)
 * and matches the leads_crm blueprint v2 (Discovery Campaigns, Discovered
 * Leads) and src/lib/baserow/sync/adapters.server.ts.
 *
 *   bun run scripts/add-baserow-discovery-sync.ts             # create
 *   bun run scripts/add-baserow-discovery-sync.ts --rollback  # drop
 *
 * Create: one transaction, every statement guarded, safe to re-run.
 *  - `version bigint NOT NULL DEFAULT 1` on discovery_campaigns and
 *    discovery_leads.
 *  - discovery_campaigns: the shared bump trigger, and an enqueue trigger
 *    (key discovery_campaigns) like every other synced table.
 *  - discovery_leads: its own bump trigger, which ignores the pipeline's
 *    bookkeeping (lease, attempts, next attempt, updated_at) so a retry does
 *    not rewrite the Baserow row; it enqueues (key discovered_leads) only when
 *    the version moved. A new lead, or one changing stage, bumps its campaign
 *    (the counts); a verification change bumps the person (Leads' Email Status).
 *  - discovery_executions: a run starting or changing status bumps its
 *    campaign (Discovery Status shows the latest run).
 *  - lead_research: a new or changed report bumps its person, so the Leads
 *    row's research fields follow.
 *
 * Nothing is queued unless the leads_crm workspace has sync enabled and the
 * table is registered (baserow_enqueue checks both).
 */
import { Client } from "pg";

/** What Baserow shows of a discovered lead. Anything else changing is bookkeeping. */
const LEAD_COLUMNS = [
  "campaign_id", "execution_id", "person_id", "linkedin_url", "stage", "stop_reason", "enrich_status", "verify_status",
  "research_status", "sync_status", "enrichment", "enriched_at", "credits_left", "email_checks", "outreach_email",
  "verified_at", "researched_at", "crm_record_id", "synced_at", "last_error",
];
const tuple = (prefix: string) => `row(${LEAD_COLUMNS.map((c) => `${prefix}.${c}`).join(", ")})`;

const STATEMENTS = [
  `ALTER TABLE discovery_campaigns ADD COLUMN IF NOT EXISTS version bigint NOT NULL DEFAULT 1`,
  `ALTER TABLE discovery_leads ADD COLUMN IF NOT EXISTS version bigint NOT NULL DEFAULT 1`,

  /* ------------------------------------------------------ discovery_campaigns */
  `DROP TRIGGER IF EXISTS discovery_campaigns_baserow_version ON discovery_campaigns`,
  `CREATE TRIGGER discovery_campaigns_baserow_version BEFORE UPDATE ON discovery_campaigns FOR EACH ROW EXECUTE FUNCTION baserow_bump_version()`,
  `CREATE OR REPLACE FUNCTION discovery_campaigns_baserow_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$
   DECLARE r discovery_campaigns%ROWTYPE;
   BEGIN
     IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
     PERFORM baserow_enqueue(r.organization_id, 'discovery_campaigns', 'leads_crm', r.id::text,
       CASE WHEN TG_OP = 'DELETE' THEN r.version + 1 ELSE r.version END,
       CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END);
     RETURN NULL;
   END $$`,
  `DROP TRIGGER IF EXISTS discovery_campaigns_baserow_enqueue ON discovery_campaigns`,
  `CREATE TRIGGER discovery_campaigns_baserow_enqueue AFTER INSERT OR UPDATE OR DELETE ON discovery_campaigns
     FOR EACH ROW EXECUTE FUNCTION discovery_campaigns_baserow_enqueue()`,

  /* ---------------------------------------------------------- discovery_leads */
  `CREATE OR REPLACE FUNCTION discovery_leads_baserow_bump() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
     IF ${tuple("NEW")} IS DISTINCT FROM ${tuple("OLD")} AND NEW.version IS NOT DISTINCT FROM OLD.version THEN
       NEW.version := OLD.version + 1;
     END IF;
     RETURN NEW;
   END $$`,
  `DROP TRIGGER IF EXISTS discovery_leads_baserow_version ON discovery_leads`,
  `CREATE TRIGGER discovery_leads_baserow_version BEFORE UPDATE ON discovery_leads FOR EACH ROW EXECUTE FUNCTION discovery_leads_baserow_bump()`,
  `CREATE OR REPLACE FUNCTION discovery_leads_baserow_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$
   DECLARE r discovery_leads%ROWTYPE;
   BEGIN
     IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
     IF TG_OP = 'UPDATE' AND NEW.version IS NOT DISTINCT FROM OLD.version THEN RETURN NULL; END IF;
     PERFORM baserow_enqueue(r.organization_id, 'discovered_leads', 'leads_crm', r.id::text,
       CASE WHEN TG_OP = 'DELETE' THEN r.version + 1 ELSE r.version END,
       CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END);
     -- A delete is a cascade (campaign or person going): their own triggers handle them.
     IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND NEW.stage IS DISTINCT FROM OLD.stage) THEN
       UPDATE discovery_campaigns SET version = version + 1 WHERE organization_id = r.organization_id AND id = r.campaign_id;
     END IF;
     IF TG_OP = 'UPDATE' AND (NEW.verify_status IS DISTINCT FROM OLD.verify_status OR NEW.outreach_email IS DISTINCT FROM OLD.outreach_email) THEN
       UPDATE people SET version = version + 1 WHERE id = r.person_id;
     END IF;
     RETURN NULL;
   END $$`,
  `DROP TRIGGER IF EXISTS discovery_leads_baserow_enqueue ON discovery_leads`,
  `CREATE TRIGGER discovery_leads_baserow_enqueue AFTER INSERT OR UPDATE OR DELETE ON discovery_leads
     FOR EACH ROW EXECUTE FUNCTION discovery_leads_baserow_enqueue()`,

  /* ----------------------------------------------------- discovery_executions */
  // A run starting, pausing or finishing changes the campaign's Discovery Status.
  `CREATE OR REPLACE FUNCTION discovery_executions_baserow_touch() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
     IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
       UPDATE discovery_campaigns SET version = version + 1 WHERE organization_id = NEW.organization_id AND id = NEW.campaign_id;
     END IF;
     RETURN NULL;
   END $$`,
  `DROP TRIGGER IF EXISTS discovery_executions_baserow_touch ON discovery_executions`,
  `CREATE TRIGGER discovery_executions_baserow_touch AFTER INSERT OR UPDATE ON discovery_executions FOR EACH ROW EXECUTE FUNCTION discovery_executions_baserow_touch()`,

  /* ------------------------------------------------------------ lead_research */
  `CREATE OR REPLACE FUNCTION lead_research_baserow_touch() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
     IF NEW.person_id IS NOT NULL THEN UPDATE people SET version = version + 1 WHERE id = NEW.person_id; END IF;
     RETURN NULL;
   END $$`,
  `DROP TRIGGER IF EXISTS lead_research_baserow_touch ON lead_research`,
  `CREATE TRIGGER lead_research_baserow_touch AFTER INSERT OR UPDATE ON lead_research FOR EACH ROW EXECUTE FUNCTION lead_research_baserow_touch()`,
];

const ROLLBACK = [
  `DROP TRIGGER IF EXISTS discovery_executions_baserow_touch ON discovery_executions`,
  `DROP FUNCTION IF EXISTS discovery_executions_baserow_touch()`,
  `DROP TRIGGER IF EXISTS lead_research_baserow_touch ON lead_research`,
  `DROP FUNCTION IF EXISTS lead_research_baserow_touch()`,
  `DROP TRIGGER IF EXISTS discovery_leads_baserow_enqueue ON discovery_leads`,
  `DROP FUNCTION IF EXISTS discovery_leads_baserow_enqueue()`,
  `DROP TRIGGER IF EXISTS discovery_leads_baserow_version ON discovery_leads`,
  `DROP FUNCTION IF EXISTS discovery_leads_baserow_bump()`,
  `DROP TRIGGER IF EXISTS discovery_campaigns_baserow_enqueue ON discovery_campaigns`,
  `DROP FUNCTION IF EXISTS discovery_campaigns_baserow_enqueue()`,
  `DROP TRIGGER IF EXISTS discovery_campaigns_baserow_version ON discovery_campaigns`,
  `ALTER TABLE discovery_leads DROP COLUMN IF EXISTS version`,
  `ALTER TABLE discovery_campaigns DROP COLUMN IF EXISTS version`,
];

async function run(statements: string[]) {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === "disable" ? false : /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    await client.query("SET lock_timeout = '5s'");
    await client.query("BEGIN");
    try {
      const { rows } = await client.query<{ present: boolean }>(`SELECT to_regproc('baserow_enqueue') IS NOT NULL AS present`);
      if (!rows[0]?.present) throw new Error("Run scripts/create-baserow-sync-tables.ts first (baserow_enqueue is missing).");
      for (const statement of statements) await client.query(statement);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
    const { rows } = await client.query<{ tgname: string }>(
      `SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE ANY (ARRAY['discovery_%baserow%', 'lead_research_baserow%']) ORDER BY 1`);
    console.log(`triggers: ${rows.map((r) => r.tgname).join(", ") || "none"}`);
  } finally {
    await client.end();
  }
}

run(process.argv.includes("--rollback") ? ROLLBACK : STATEMENTS)
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });

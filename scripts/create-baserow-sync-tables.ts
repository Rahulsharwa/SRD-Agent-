/**
 * The Baserow sync — Phase 7 of docs/baserow-cloud/plan.md (§3.2, §4, §5).
 * Matches src/lib/baserow/schema.ts, src/lib/baserow/sync/ and the tenancy
 * registry.
 *
 *   bun run scripts/create-baserow-sync-tables.ts             # create
 *   bun run scripts/create-baserow-sync-tables.ts --rollback  # drop (see below)
 *
 * Create: one transaction, every statement guarded, safe to re-run.
 *  - `version bigint NOT NULL DEFAULT 1` on people, companies,
 *    outreach_suppression_list, outreach_campaigns, outreach_leads and
 *    outreach_emails, bumped by a BEFORE UPDATE trigger whenever the row
 *    actually changes.
 *  - baserow_row_map: (table registry id, entity id) → Baserow row id, with
 *    the values last written or read (the base of the three-way compare).
 *  - baserow_sync_outbox: ONE row per (table registry id, entity), not per
 *    change; desired / claimed / completed versions and a fenced lease.
 *  - baserow_sync_conflicts: what Sync health shows a person.
 *  - baserow_workspaces.sync_enabled (default false: nothing is queued or
 *    sent to Baserow until an owner or admin switches a workspace on) and
 *    baserow_tables.webhook_id / webhook_secret (encrypted).
 *  - AFTER triggers on every synced source table enqueue the entity in the
 *    same transaction as the change, whatever wrote it (app, script, SQL),
 *    but only for a registered table of a workspace with sync enabled.
 *    A Do Not Contact change bumps the person, so their Leads row follows.
 *
 * Rollback: drops the triggers, functions, three tables and added columns.
 * Baserow itself is not touched.
 */
import { Client } from "pg";

/** Source table → (logical Baserow table key, workspace purpose, how to find its organization). */
const SOURCES = [
  { table: "people", key: "leads", purpose: "leads_crm", org: "r.organization_id" },
  { table: "companies", key: "companies", purpose: "leads_crm", org: "r.organization_id" },
  { table: "outreach_suppression_list", key: "suppressions", purpose: "leads_crm", org: "r.organization_id" },
  { table: "outreach_campaigns", key: "campaigns", purpose: "campaigns", org: "r.organization_id" },
  { table: "outreach_leads", key: "enrollments", purpose: "campaigns", org: "(SELECT c.organization_id FROM outreach_campaigns c WHERE c.id = r.campaign_id)" },
  { table: "outreach_emails", key: "emails", purpose: "campaigns",
    org: "(SELECT c.organization_id FROM outreach_leads l JOIN outreach_campaigns c ON c.id = l.campaign_id WHERE l.id = r.lead_id)" },
] as const;

const STATEMENTS = [
  ...SOURCES.map(({ table }) => `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS version bigint NOT NULL DEFAULT 1`),

  `ALTER TABLE baserow_workspaces ADD COLUMN IF NOT EXISTS sync_enabled boolean NOT NULL DEFAULT false`,
  `ALTER TABLE baserow_workspaces ADD COLUMN IF NOT EXISTS sync_enabled_at timestamptz`,
  `ALTER TABLE baserow_workspaces ADD COLUMN IF NOT EXISTS sync_enabled_by text`,
  `ALTER TABLE baserow_tables ADD COLUMN IF NOT EXISTS webhook_id integer`,
  `ALTER TABLE baserow_tables ADD COLUMN IF NOT EXISTS webhook_secret text`,
  `CREATE INDEX IF NOT EXISTS baserow_tables_org_key_idx ON baserow_tables (organization_id, key)`,

  `CREATE TABLE IF NOT EXISTS baserow_row_map (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     table_id uuid NOT NULL,
     entity_id text NOT NULL,
     baserow_row_id integer,
     local_version bigint NOT NULL DEFAULT 0,
     last_synced_version bigint NOT NULL DEFAULT 0,
     last_synced_hash text,
     last_synced_values jsonb NOT NULL DEFAULT '{}'::jsonb,
     remote_modified_at timestamptz,
     last_synced_at timestamptz,
     tombstoned_at timestamptz,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT baserow_row_map_table_fk FOREIGN KEY (organization_id, table_id)
       REFERENCES baserow_tables (organization_id, id) ON DELETE CASCADE
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS baserow_row_map_org_table_entity_uq ON baserow_row_map (organization_id, table_id, entity_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS baserow_row_map_org_table_row_uq ON baserow_row_map (organization_id, table_id, baserow_row_id)
     WHERE baserow_row_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS baserow_sync_outbox (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     table_id uuid NOT NULL,
     entity_id text NOT NULL,
     operation text NOT NULL DEFAULT 'upsert' CHECK (operation IN ('upsert', 'delete')),
     desired_version bigint NOT NULL DEFAULT 0,
     claimed_version bigint,
     completed_version bigint NOT NULL DEFAULT 0,
     lease_version bigint NOT NULL DEFAULT 0,
     lease_until timestamptz,
     request_started_at timestamptz,
     status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'uncertain', 'reconciling', 'synced',
       'retry_wait', 'conflict', 'manual_review', 'blocked', 'dead_letter')),
     attempts integer NOT NULL DEFAULT 0,
     next_attempt_at timestamptz NOT NULL DEFAULT now(),
     repair boolean NOT NULL DEFAULT false,
     error_code text,
     error text,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT baserow_sync_outbox_table_fk FOREIGN KEY (organization_id, table_id)
       REFERENCES baserow_tables (organization_id, id) ON DELETE CASCADE
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS baserow_sync_outbox_org_table_entity_uq ON baserow_sync_outbox (organization_id, table_id, entity_id)`,
  `CREATE INDEX IF NOT EXISTS baserow_sync_outbox_due_idx ON baserow_sync_outbox (next_attempt_at, id)
     WHERE status IN ('pending', 'retry_wait', 'uncertain')`,
  `CREATE INDEX IF NOT EXISTS baserow_sync_outbox_org_status_idx ON baserow_sync_outbox (organization_id, status)`,

  `CREATE TABLE IF NOT EXISTS baserow_sync_conflicts (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     table_id uuid NOT NULL,
     entity_id text,
     baserow_row_id integer,
     field text,
     kind text NOT NULL,
     base_value jsonb,
     agentsdr_value jsonb,
     baserow_value jsonb,
     rule text NOT NULL,
     detail text,
     status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
     resolution text,
     resolved_by text,
     resolved_at timestamptz,
     created_at timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT baserow_sync_conflicts_table_fk FOREIGN KEY (organization_id, table_id)
       REFERENCES baserow_tables (organization_id, id) ON DELETE CASCADE
   )`,
  `CREATE INDEX IF NOT EXISTS baserow_sync_conflicts_org_status_idx ON baserow_sync_conflicts (organization_id, status, created_at DESC)`,

  /* --------------------------------------------------------------- versions */
  `CREATE OR REPLACE FUNCTION baserow_bump_version() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
     IF row(NEW.*) IS DISTINCT FROM row(OLD.*) AND NEW.version IS NOT DISTINCT FROM OLD.version THEN
       NEW.version := OLD.version + 1;
     END IF;
     RETURN NEW;
   END $$`,
  ...SOURCES.flatMap(({ table }) => [
    `DROP TRIGGER IF EXISTS ${table}_baserow_version ON ${table}`,
    `CREATE TRIGGER ${table}_baserow_version BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION baserow_bump_version()`,
  ]),

  /* ---------------------------------------------------------------- enqueue */
  // One outbox row per (registered table, entity). A row already in flight
  // keeps its status: the worker sees desired > claimed when it finishes and
  // goes again. A blocked, conflicting or held row stays so until a person or
  // the structure check clears it.
  `CREATE OR REPLACE FUNCTION baserow_enqueue(p_org uuid, p_key text, p_purpose text, p_entity text, p_version bigint, p_op text)
   RETURNS void LANGUAGE plpgsql AS $$
   BEGIN
     IF p_org IS NULL THEN RETURN; END IF;
     INSERT INTO baserow_sync_outbox (organization_id, table_id, entity_id, operation, desired_version, status, next_attempt_at)
     SELECT p_org, t.id, p_entity, p_op, p_version, 'pending', now()
       FROM baserow_tables t
       JOIN baserow_workspaces w ON w.organization_id = t.organization_id AND w.id = t.workspace_id
      WHERE t.organization_id = p_org AND t.key = p_key AND w.purpose = p_purpose AND w.sync_enabled
        AND t.baserow_table_id IS NOT NULL AND t.direction IN ('push', 'both')
     ON CONFLICT (organization_id, table_id, entity_id) DO UPDATE SET
       desired_version = greatest(baserow_sync_outbox.desired_version, excluded.desired_version),
       operation = excluded.operation,
       status = CASE WHEN baserow_sync_outbox.status IN ('synced', 'dead_letter') THEN 'pending' ELSE baserow_sync_outbox.status END,
       attempts = CASE WHEN baserow_sync_outbox.status IN ('synced', 'dead_letter') THEN 0 ELSE baserow_sync_outbox.attempts END,
       next_attempt_at = CASE WHEN baserow_sync_outbox.status IN ('synced', 'dead_letter') THEN now() ELSE baserow_sync_outbox.next_attempt_at END,
       updated_at = now();
   END $$`,
  ...SOURCES.flatMap(({ table, key, purpose, org }) => [
    `CREATE OR REPLACE FUNCTION ${table}_baserow_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$
     DECLARE r ${table}%ROWTYPE;
     BEGIN
       IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
       PERFORM baserow_enqueue(${org}, '${key}', '${purpose}', r.id::text,
         CASE WHEN TG_OP = 'DELETE' THEN r.version + 1 ELSE r.version END,
         CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END);
       RETURN NULL;
     END $$`,
    `DROP TRIGGER IF EXISTS ${table}_baserow_enqueue ON ${table}`,
    `CREATE TRIGGER ${table}_baserow_enqueue AFTER INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${table}_baserow_enqueue()`,
  ]),
  // Do Not Contact is part of the person's Leads row: bump the person.
  `CREATE OR REPLACE FUNCTION crm_person_contact_policies_baserow_touch() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
     UPDATE people SET version = version + 1 WHERE id = coalesce(NEW.person_id, OLD.person_id);
     RETURN NULL;
   END $$`,
  `DROP TRIGGER IF EXISTS crm_person_contact_policies_baserow_touch ON crm_person_contact_policies`,
  `CREATE TRIGGER crm_person_contact_policies_baserow_touch AFTER INSERT OR UPDATE OR DELETE ON crm_person_contact_policies
     FOR EACH ROW EXECUTE FUNCTION crm_person_contact_policies_baserow_touch()`,
];

const TABLES = ["baserow_row_map", "baserow_sync_outbox", "baserow_sync_conflicts"];

async function withClient<T>(fn: (client: Client) => Promise<T>) {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === "disable" ? false : /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    await client.query("SET lock_timeout = '5s'");
    await client.query("SET statement_timeout = '5min'");
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function inTransaction(statements: string[]) {
  await withClient(async (client) => {
    await client.query("BEGIN");
    try {
      for (const statement of statements) await client.query(statement);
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
    const enabled = await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM baserow_workspaces WHERE sync_enabled`).catch(() => null);
    if (enabled) console.log(`workspaces with sync enabled: ${enabled.rows[0].n}`);
  });
}

const rollback = [
  `DROP TRIGGER IF EXISTS crm_person_contact_policies_baserow_touch ON crm_person_contact_policies`,
  `DROP FUNCTION IF EXISTS crm_person_contact_policies_baserow_touch()`,
  ...SOURCES.flatMap(({ table }) => [
    `DROP TRIGGER IF EXISTS ${table}_baserow_enqueue ON ${table}`,
    `DROP FUNCTION IF EXISTS ${table}_baserow_enqueue()`,
    `DROP TRIGGER IF EXISTS ${table}_baserow_version ON ${table}`,
  ]),
  `DROP FUNCTION IF EXISTS baserow_enqueue(uuid, text, text, text, bigint, text)`,
  `DROP FUNCTION IF EXISTS baserow_bump_version()`,
  `DROP TABLE IF EXISTS baserow_sync_conflicts`,
  `DROP TABLE IF EXISTS baserow_sync_outbox`,
  `DROP TABLE IF EXISTS baserow_row_map`,
  `DROP INDEX IF EXISTS baserow_tables_org_key_idx`,
  `ALTER TABLE baserow_tables DROP COLUMN IF EXISTS webhook_secret`,
  `ALTER TABLE baserow_tables DROP COLUMN IF EXISTS webhook_id`,
  `ALTER TABLE baserow_workspaces DROP COLUMN IF EXISTS sync_enabled_by`,
  `ALTER TABLE baserow_workspaces DROP COLUMN IF EXISTS sync_enabled_at`,
  `ALTER TABLE baserow_workspaces DROP COLUMN IF EXISTS sync_enabled`,
  ...SOURCES.map(({ table }) => `ALTER TABLE ${table} DROP COLUMN IF EXISTS version`),
];

inTransaction(process.argv.includes("--rollback") ? rollback : STATEMENTS)
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });

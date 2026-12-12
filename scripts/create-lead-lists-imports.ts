/**
 * Phase 9 of docs/baserow-cloud/plan.md (§3.3, §3.6): lead lists and
 * background imports.
 *
 *   DATABASE_URL=… bun run scripts/create-lead-lists-imports.ts            apply
 *   DATABASE_URL=… bun run scripts/create-lead-lists-imports.ts --rollback drop
 *
 *  - `lead_lists`: a named audience per organization (unique by name, case
 *    ignored), with `version` for the Baserow sync.
 *  - `lead_list_memberships`: (list, person) unique; who added it (an import
 *    run, a person, Baserow, the API). A person is in many lists, once each.
 *  - `import_runs` gains status, target table, target list, counts, the file's
 *    hash (the same file twice is flagged), headers, mapping report, timing
 *    and `version`. Rows written before this keep status `completed`.
 *  - `import_chunks`: (run, chunk number) unique, the chunk's raw rows,
 *    status, attempts, a lease, and its result. A chunk commits its people,
 *    identities, memberships and its share of the run's counts in one
 *    transaction, so a replay adds nothing.
 *  - Baserow: version bump and enqueue triggers on lead_lists (Lead Lists)
 *    and import_runs (Import History); a membership change bumps the person
 *    and the list, so Leads' "Lead Lists" and the list's "Members" follow.
 *    Nothing is queued unless an admin switched the workspace's sync on.
 *
 * Idempotent (IF NOT EXISTS / OR REPLACE). Rollback drops what this added.
 * Baserow itself is not touched.
 */
import { Client } from "pg";

const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS lead_lists (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
     description text,
     source text NOT NULL DEFAULT 'manual'
       CHECK (source IN ('csv', 'excel', 'google_sheet', 'baserow', 'discovery', 'api', 'manual', 'mixed')),
     created_by text,
     version bigint NOT NULL DEFAULT 1,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT lead_lists_org_id_uq UNIQUE (organization_id, id)
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS lead_lists_org_name_uq ON lead_lists (organization_id, lower(btrim(name)))`,

  `CREATE TABLE IF NOT EXISTS lead_list_memberships (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     list_id uuid NOT NULL,
     person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
     added_by_type text NOT NULL CHECK (added_by_type IN ('import', 'person', 'baserow', 'api')),
     added_by text,
     import_run_id uuid,
     added_at timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT lead_list_memberships_list_fk FOREIGN KEY (organization_id, list_id) REFERENCES lead_lists (organization_id, id) ON DELETE CASCADE
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS lead_list_memberships_org_list_person_uq ON lead_list_memberships (organization_id, list_id, person_id)`,
  `CREATE INDEX IF NOT EXISTS lead_list_memberships_org_person_idx ON lead_list_memberships (organization_id, person_id)`,

  `ALTER TABLE import_runs ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'completed'`,
  `DO $$ BEGIN
     ALTER TABLE import_runs ADD CONSTRAINT import_runs_status_check
       CHECK (status IN ('uploaded', 'queued', 'running', 'completed', 'completed_with_issues', 'failed', 'cancelled'));
   EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
  `ALTER TABLE import_runs ADD COLUMN IF NOT EXISTS target_key text NOT NULL DEFAULT 'leads'`,
  `DO $$ BEGIN
     ALTER TABLE import_runs ADD CONSTRAINT import_runs_target_key_check CHECK (target_key IN ('leads', 'companies', 'suppressions'));
   EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
  `ALTER TABLE import_runs ADD COLUMN IF NOT EXISTS target_list_id uuid REFERENCES lead_lists(id) ON DELETE SET NULL`,
  ...["total_rows", "processed", "inserted", "duplicates", "invalid", "review"].map(
    (column) => `ALTER TABLE import_runs ADD COLUMN IF NOT EXISTS ${column} integer NOT NULL DEFAULT 0`),
  `ALTER TABLE import_runs ADD COLUMN IF NOT EXISTS file_hash text`,
  `ALTER TABLE import_runs ADD COLUMN IF NOT EXISTS file_size integer`,
  `ALTER TABLE import_runs ADD COLUMN IF NOT EXISTS headers jsonb`,
  `ALTER TABLE import_runs ADD COLUMN IF NOT EXISTS report jsonb`,
  `ALTER TABLE import_runs ADD COLUMN IF NOT EXISTS error text`,
  `ALTER TABLE import_runs ADD COLUMN IF NOT EXISTS created_by text`,
  `ALTER TABLE import_runs ADD COLUMN IF NOT EXISTS started_at timestamptz`,
  `ALTER TABLE import_runs ADD COLUMN IF NOT EXISTS finished_at timestamptz`,
  `ALTER TABLE import_runs ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now()`,
  `ALTER TABLE import_runs ADD COLUMN IF NOT EXISTS version bigint NOT NULL DEFAULT 1`,
  `CREATE INDEX IF NOT EXISTS import_runs_org_file_hash_idx ON import_runs (organization_id, file_hash) WHERE file_hash IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS import_runs_active_idx ON import_runs (status) WHERE status IN ('queued', 'running')`,

  `CREATE TABLE IF NOT EXISTS import_chunks (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     run_id uuid NOT NULL REFERENCES import_runs(id) ON DELETE CASCADE,
     chunk_number integer NOT NULL CHECK (chunk_number >= 0),
     start_row integer NOT NULL,
     end_row integer NOT NULL,
     rows jsonb,
     status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed')),
     attempts integer NOT NULL DEFAULT 0,
     lease_holder text,
     lease_until timestamptz,
     result jsonb,
     error text,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS import_chunks_run_number_uq ON import_chunks (run_id, chunk_number)`,
  `CREATE INDEX IF NOT EXISTS import_chunks_org_idx ON import_chunks (organization_id, run_id)`,
  `CREATE INDEX IF NOT EXISTS import_chunks_claim_idx ON import_chunks (status, lease_until) WHERE status IN ('pending', 'running')`,

  /* ------------------------------------------------------ Baserow sync */
  ...["lead_lists", "import_runs"].flatMap((table) => [
    `DROP TRIGGER IF EXISTS ${table}_baserow_version ON ${table}`,
    `CREATE TRIGGER ${table}_baserow_version BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION baserow_bump_version()`,
  ]),
  ...([["lead_lists", "lead_lists"], ["import_runs", "import_history"]] as const).flatMap(([table, key]) => [
    `CREATE OR REPLACE FUNCTION ${table}_baserow_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$
     DECLARE r ${table}%ROWTYPE;
     BEGIN
       IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
       PERFORM baserow_enqueue(r.organization_id, '${key}', 'leads_crm', r.id::text,
         CASE WHEN TG_OP = 'DELETE' THEN r.version + 1 ELSE r.version END,
         CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END);
       RETURN NULL;
     END $$`,
    `DROP TRIGGER IF EXISTS ${table}_baserow_enqueue ON ${table}`,
    `CREATE TRIGGER ${table}_baserow_enqueue AFTER INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${table}_baserow_enqueue()`,
  ]),
  // A membership is part of the person's Leads row ("Lead Lists") and the list's count ("Members").
  `CREATE OR REPLACE FUNCTION lead_list_memberships_baserow_touch() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
     UPDATE people SET version = version + 1 WHERE id = coalesce(NEW.person_id, OLD.person_id);
     UPDATE lead_lists SET version = version + 1 WHERE id = coalesce(NEW.list_id, OLD.list_id);
     RETURN NULL;
   END $$`,
  `DROP TRIGGER IF EXISTS lead_list_memberships_baserow_touch ON lead_list_memberships`,
  `CREATE TRIGGER lead_list_memberships_baserow_touch AFTER INSERT OR DELETE ON lead_list_memberships
     FOR EACH ROW EXECUTE FUNCTION lead_list_memberships_baserow_touch()`,
];

const ROLLBACK = [
  `DROP TRIGGER IF EXISTS lead_list_memberships_baserow_touch ON lead_list_memberships`,
  `DROP FUNCTION IF EXISTS lead_list_memberships_baserow_touch()`,
  ...["lead_lists", "import_runs"].flatMap((table) => [
    `DROP TRIGGER IF EXISTS ${table}_baserow_enqueue ON ${table}`,
    `DROP FUNCTION IF EXISTS ${table}_baserow_enqueue()`,
    `DROP TRIGGER IF EXISTS ${table}_baserow_version ON ${table}`,
  ]),
  `DROP TABLE IF EXISTS import_chunks`,
  `DROP INDEX IF EXISTS import_runs_org_file_hash_idx`,
  `DROP INDEX IF EXISTS import_runs_active_idx`,
  `ALTER TABLE import_runs DROP CONSTRAINT IF EXISTS import_runs_status_check`,
  `ALTER TABLE import_runs DROP CONSTRAINT IF EXISTS import_runs_target_key_check`,
  ...["status", "target_key", "target_list_id", "total_rows", "processed", "inserted", "duplicates", "invalid", "review",
    "file_hash", "file_size", "headers", "report", "error", "created_by", "started_at", "finished_at", "updated_at", "version"]
    .map((column) => `ALTER TABLE import_runs DROP COLUMN IF EXISTS ${column}`),
  `DROP TABLE IF EXISTS lead_list_memberships`,
  `DROP TABLE IF EXISTS lead_lists`,
];

const TABLES = ["lead_lists", "lead_list_memberships", "import_chunks", "import_runs"];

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

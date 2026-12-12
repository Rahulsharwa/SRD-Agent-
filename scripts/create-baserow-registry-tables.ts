/**
 * Baserow table / field registry and schema migrations, Phase 2 of
 * docs/baserow-cloud/plan.md (§3.1, §10). Matches src/lib/baserow/schema.ts
 * and src/lib/tenancy/registry.ts (all three new tables scoped). Needs the
 * Phase 1 tables (scripts/create-baserow-connection-tables.ts).
 *
 *   bun run scripts/create-baserow-registry-tables.ts             # create
 *   bun run scripts/create-baserow-registry-tables.ts --rollback  # drop (see below)
 *
 * Create: one transaction, every statement guarded, so a re-run changes
 * nothing and a failure leaves nothing half-made. One change to a Phase 1
 * table, additive only: baserow_workspaces gains `checked_at` and a unique
 * (organization_id, id), which the registry's composite foreign key needs.
 * The registry fills itself on the first structure check (Settings →
 * Baserow); nothing is backfilled here.
 *
 * Rollback: drops the three tables and the two additions in one transaction.
 * Nothing outside the registry reads them yet. What is lost: the Baserow
 * table and field ids found by checks (the next check finds them again by
 * name) and the record of past Fix automatically runs. Nothing in Baserow is
 * touched either way. Roll this back before rolling back Phase 1.
 */
import { Client } from "pg";

const STATEMENTS = [
  `ALTER TABLE baserow_workspaces ADD COLUMN IF NOT EXISTS checked_at timestamptz`,
  `DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'baserow_workspaces_org_id_uq') THEN
       ALTER TABLE baserow_workspaces ADD CONSTRAINT baserow_workspaces_org_id_uq UNIQUE (organization_id, id);
     END IF;
   END $$`,

  `CREATE TABLE IF NOT EXISTS baserow_tables (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     workspace_id uuid NOT NULL,
     key text NOT NULL,
     name text NOT NULL,
     baserow_table_id integer CHECK (baserow_table_id > 0),
     direction text NOT NULL CHECK (direction IN ('push', 'pull', 'both')),
     customer_creates text NOT NULL CHECK (customer_creates IN ('yes', 'validated', 'draft', 'no')),
     optional boolean NOT NULL DEFAULT false,
     status text NOT NULL DEFAULT 'unchecked' CHECK (status IN ('unchecked', 'ok', 'missing_fields', 'broken', 'missing')),
     row_count integer,
     sync_status text NOT NULL DEFAULT 'not_started',
     last_checked_at timestamptz,
     last_synced_at timestamptz,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT baserow_tables_org_id_uq UNIQUE (organization_id, id),
     CONSTRAINT baserow_tables_workspace_fk FOREIGN KEY (organization_id, workspace_id)
       REFERENCES baserow_workspaces (organization_id, id)
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS baserow_tables_org_workspace_key_uq ON baserow_tables (organization_id, workspace_id, key)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS baserow_tables_org_workspace_baserow_uq ON baserow_tables (organization_id, workspace_id, baserow_table_id) WHERE baserow_table_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS baserow_fields (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     table_id uuid NOT NULL,
     key text NOT NULL,
     name text NOT NULL,
     kind text NOT NULL,
     expected_type text NOT NULL,
     expected jsonb NOT NULL DEFAULT '{}'::jsonb,
     baserow_field_id integer CHECK (baserow_field_id > 0),
     actual_name text,
     actual_type text,
     required boolean NOT NULL DEFAULT false,
     owner text NOT NULL CHECK (owner IN ('agentsdr', 'baserow', 'both')),
     status text NOT NULL DEFAULT 'unchecked' CHECK (status IN ('unchecked', 'ok', 'compatible', 'missing', 'wrong_type', 'missing_options', 'wrong_link')),
     detail text,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT baserow_fields_table_fk FOREIGN KEY (organization_id, table_id)
       REFERENCES baserow_tables (organization_id, id) ON DELETE CASCADE
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS baserow_fields_org_table_key_uq ON baserow_fields (organization_id, table_id, key)`,

  `CREATE TABLE IF NOT EXISTS baserow_schema_migrations (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     workspace_id uuid NOT NULL,
     blueprint_key text NOT NULL,
     from_version text,
     to_version text NOT NULL,
     kind text NOT NULL DEFAULT 'fix' CHECK (kind IN ('fix', 'upgrade')),
     status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'applied', 'partial', 'failed')),
     differences jsonb NOT NULL DEFAULT '{}'::jsonb,
     plan jsonb NOT NULL DEFAULT '{}'::jsonb,
     results jsonb NOT NULL DEFAULT '[]'::jsonb,
     error text,
     started_by text,
     created_at timestamptz NOT NULL DEFAULT now(),
     applied_at timestamptz,
     verified_at timestamptz,
     CONSTRAINT baserow_schema_migrations_workspace_fk FOREIGN KEY (organization_id, workspace_id)
       REFERENCES baserow_workspaces (organization_id, id)
   )`,
  `CREATE INDEX IF NOT EXISTS baserow_schema_migrations_org_workspace_idx ON baserow_schema_migrations (organization_id, workspace_id, created_at DESC)`,
  // One Fix automatically at a time per workspace; a stale run is closed before a new one starts.
  `CREATE UNIQUE INDEX IF NOT EXISTS baserow_schema_migrations_one_running_uq ON baserow_schema_migrations (organization_id, workspace_id) WHERE status = 'running'`,
];

const TABLES = ["baserow_tables", "baserow_fields", "baserow_schema_migrations"];

async function withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set — check .env.local");
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === "disable" ? false : /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    await client.query("SET lock_timeout = '5s'");
    await client.query("SET statement_timeout = '2min'");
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
      console.log(`${table} ${rows[0]?.present ? "present" : "absent"}`);
    }
  });
}

const rollback = [
  `DROP TABLE IF EXISTS baserow_fields`,
  `DROP TABLE IF EXISTS baserow_tables`,
  `DROP TABLE IF EXISTS baserow_schema_migrations`,
  `ALTER TABLE baserow_workspaces DROP CONSTRAINT IF EXISTS baserow_workspaces_org_id_uq`,
  `ALTER TABLE baserow_workspaces DROP COLUMN IF EXISTS checked_at`,
];

inTransaction(process.argv.includes("--rollback") ? rollback : STATEMENTS)
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });

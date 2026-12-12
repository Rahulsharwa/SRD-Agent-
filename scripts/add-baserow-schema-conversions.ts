/**
 * Schema migrations — Phase 11 of docs/baserow-cloud/plan.md (§10). Matches
 * src/lib/baserow/schema.ts and the tenancy registry.
 *
 *   bun run scripts/add-baserow-schema-conversions.ts             # create
 *   bun run scripts/add-baserow-schema-conversions.ts --rollback  # drop
 *
 * Create: one transaction, every statement guarded, safe to re-run.
 *  - baserow_schema_migrations.kind also takes 'conversion' (a guided type
 *    change of one field), and the run names the table and field it changed.
 *  - baserow_field_backups: before a guided conversion changes a field's
 *    type, every non-empty value it held, per Baserow row, so a value that
 *    could not convert is kept and shown (and can be put back by hand).
 *
 * Rollback drops the backups and the new columns and narrows kind back
 * (conversion runs are deleted first). Baserow itself is not touched.
 */
import { Client } from "pg";

const STATEMENTS = [
  `ALTER TABLE baserow_schema_migrations DROP CONSTRAINT IF EXISTS baserow_schema_migrations_kind_check`,
  `ALTER TABLE baserow_schema_migrations ADD CONSTRAINT baserow_schema_migrations_kind_check CHECK (kind IN ('fix', 'upgrade', 'conversion'))`,
  `ALTER TABLE baserow_schema_migrations ADD COLUMN IF NOT EXISTS table_key text`,
  `ALTER TABLE baserow_schema_migrations ADD COLUMN IF NOT EXISTS field_key text`,

  `CREATE TABLE IF NOT EXISTS baserow_field_backups (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     migration_id uuid NOT NULL REFERENCES baserow_schema_migrations(id) ON DELETE CASCADE,
     table_id uuid NOT NULL,
     field_key text NOT NULL,
     baserow_row_id integer NOT NULL CHECK (baserow_row_id > 0),
     entity_id text,
     old_type text NOT NULL,
     old_value jsonb NOT NULL,
     converted jsonb,
     outcome text NOT NULL CHECK (outcome IN ('converted', 'lost')),
     created_at timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT baserow_field_backups_table_fk FOREIGN KEY (organization_id, table_id)
       REFERENCES baserow_tables (organization_id, id) ON DELETE CASCADE
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS baserow_field_backups_org_migration_row_uq ON baserow_field_backups (organization_id, migration_id, baserow_row_id)`,
];

const TABLES = ["baserow_schema_migrations", "baserow_field_backups"];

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
  });
}

const rollback = [
  `DROP TABLE IF EXISTS baserow_field_backups`,
  `DELETE FROM baserow_schema_migrations WHERE kind = 'conversion'`,
  `ALTER TABLE baserow_schema_migrations DROP CONSTRAINT IF EXISTS baserow_schema_migrations_kind_check`,
  `ALTER TABLE baserow_schema_migrations ADD CONSTRAINT baserow_schema_migrations_kind_check CHECK (kind IN ('fix', 'upgrade'))`,
  `ALTER TABLE baserow_schema_migrations DROP COLUMN IF EXISTS field_key`,
  `ALTER TABLE baserow_schema_migrations DROP COLUMN IF EXISTS table_key`,
];

inTransaction(process.argv.includes("--rollback") ? rollback : STATEMENTS)
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });

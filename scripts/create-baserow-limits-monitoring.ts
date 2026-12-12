/**
 * Limits, reconciliation and monitoring — Phase 8 of docs/baserow-cloud/plan.md
 * (§3.2, §7, §9). Matches src/lib/baserow/schema.ts,
 * src/lib/monitoring/schema.ts and the tenancy registry.
 *
 *   bun run scripts/create-baserow-limits-monitoring.ts             # create
 *   bun run scripts/create-baserow-limits-monitoring.ts --rollback  # drop
 *
 * Create: one transaction, every statement guarded, safe to re-run.
 *  - baserow_rate_slots: the shared semaphore per quota group (slot, holder,
 *    lease); a slot whose lease ran out is free again.
 *  - baserow_reconcile_cursors: per synced table, the incremental cursor
 *    (Baserow's Updated At), the last incremental and full compare, rows
 *    checked, drift found, and a lease so one instance reconciles a table.
 *  - worker_heartbeats (platform-wide): each background loop's last beat.
 *  - monitoring_checks (platform-wide; organization_id null for the
 *    platform's own checks): the current result of each §9 check, with when
 *    it started failing.
 * The quota group's circuit (state, opened at, failures, cooldown) already
 * lives on baserow_quota_groups (Phase 1).
 *
 * Rollback drops the four tables. Baserow itself is not touched.
 */
import { Client } from "pg";

const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS baserow_rate_slots (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     quota_group_id uuid NOT NULL,
     slot integer NOT NULL CHECK (slot > 0),
     holder text,
     lease_until timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT baserow_rate_slots_group_fk FOREIGN KEY (organization_id, quota_group_id)
       REFERENCES baserow_quota_groups (organization_id, id) ON DELETE CASCADE
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS baserow_rate_slots_org_group_slot_uq ON baserow_rate_slots (organization_id, quota_group_id, slot)`,

  `CREATE TABLE IF NOT EXISTS baserow_reconcile_cursors (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     table_id uuid NOT NULL,
     cursor_at timestamptz,
     last_incremental_at timestamptz,
     last_full_at timestamptz,
     rows_checked integer NOT NULL DEFAULT 0,
     drift_found integer NOT NULL DEFAULT 0,
     last_error text,
     lease_holder text,
     lease_until timestamptz,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT baserow_reconcile_cursors_table_fk FOREIGN KEY (organization_id, table_id)
       REFERENCES baserow_tables (organization_id, id) ON DELETE CASCADE
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS baserow_reconcile_cursors_org_table_uq ON baserow_reconcile_cursors (organization_id, table_id)`,

  `CREATE TABLE IF NOT EXISTS worker_heartbeats (
     worker text NOT NULL,
     instance text NOT NULL,
     beat_at timestamptz NOT NULL DEFAULT now(),
     detail jsonb,
     PRIMARY KEY (worker, instance)
   )`,

  `CREATE TABLE IF NOT EXISTS monitoring_checks (
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     check_key text NOT NULL,
     organization_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
     status text NOT NULL CHECK (status IN ('ok', 'warning', 'critical', 'unknown')),
     value double precision,
     message text,
     detail jsonb,
     first_failed_at timestamptz,
     checked_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS monitoring_checks_key_org_uq ON monitoring_checks (check_key, coalesce(organization_id, '00000000-0000-0000-0000-000000000000'::uuid))`,
  `CREATE INDEX IF NOT EXISTS monitoring_checks_org_idx ON monitoring_checks (organization_id, status)`,
];

const TABLES = ["baserow_rate_slots", "baserow_reconcile_cursors", "worker_heartbeats", "monitoring_checks"];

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
  `DROP TABLE IF EXISTS monitoring_checks`,
  `DROP TABLE IF EXISTS worker_heartbeats`,
  `DROP TABLE IF EXISTS baserow_reconcile_cursors`,
  `DROP TABLE IF EXISTS baserow_rate_slots`,
];

inTransaction(process.argv.includes("--rollback") ? rollback : STATEMENTS)
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });

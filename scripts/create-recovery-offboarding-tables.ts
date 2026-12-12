/**
 * Phase 12 of docs/baserow-cloud/plan.md (§3.9, §8): recovery and offboarding.
 *
 *   DATABASE_URL=… bun run scripts/create-recovery-offboarding-tables.ts            apply
 *   DATABASE_URL=… bun run scripts/create-recovery-offboarding-tables.ts --rollback drop
 *
 *  - `recovery_holds`: platform-wide. While one is open (released_at null),
 *    nothing goes out: every outbound loop and the outbound guard
 *    (src/lib/outbound/guard.server.ts) refuse. Opened in a restored database
 *    by `scripts/recover-after-restore.ts --hold`, released by its `--apply`
 *    run once providers and Baserow have been read back. One open at a time.
 *  - `tenant_deletion_jobs` / `tenant_deletion_resources`: an organization's
 *    deletion, step by step (src/lib/offboarding/). They name the
 *    organization by id WITHOUT a foreign key, so the job survives the
 *    organization's own deletion, can resume after a crash, and keeps the
 *    evidence (what, when, by whom; no personal data). One open job per
 *    organization.
 *
 * All three are platform tables (GLOBAL in src/lib/tenancy/registry.ts): read
 * by the platform operator, never through an organization's scope.
 *
 * Idempotent (IF NOT EXISTS). Rollback drops all three; a deletion job's
 * evidence goes with them, so roll back only on a database where none ran.
 */
import { Client } from "pg";

const JOB_STATUSES = ["requested", "running", "completed", "failed", "cancelled"];
const RESOURCE_STATUSES = ["pending", "done", "failed", "skipped"];
const list = (values: string[]) => values.map((v) => `'${v}'`).join(", ");

const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS recovery_holds (
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     reason text NOT NULL,
     restore_point timestamptz,
     created_at timestamptz NOT NULL DEFAULT now(),
     created_by text,
     released_at timestamptz,
     released_by text,
     report jsonb
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS recovery_holds_one_open_uq ON recovery_holds ((true)) WHERE released_at IS NULL`,

  `CREATE TABLE IF NOT EXISTS tenant_deletion_jobs (
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     organization_id uuid NOT NULL,
     organization_name text NOT NULL,
     requested_by text NOT NULL,
     requested_at timestamptz NOT NULL DEFAULT now(),
     delete_baserow_workspaces boolean NOT NULL DEFAULT false,
     status text NOT NULL DEFAULT 'requested' CHECK (status IN (${list(JOB_STATUSES)})),
     step integer NOT NULL DEFAULT 0,
     step_key text,
     attempts integer NOT NULL DEFAULT 0,
     error text,
     lease_until timestamptz,
     started_at timestamptz,
     finished_at timestamptz,
     evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS tenant_deletion_jobs_one_open_uq ON tenant_deletion_jobs (organization_id) WHERE status IN ('requested', 'running')`,
  `CREATE INDEX IF NOT EXISTS tenant_deletion_jobs_status_idx ON tenant_deletion_jobs (status, requested_at)`,

  `CREATE TABLE IF NOT EXISTS tenant_deletion_resources (
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     job_id uuid NOT NULL REFERENCES tenant_deletion_jobs(id) ON DELETE CASCADE,
     kind text NOT NULL,
     ref text NOT NULL,
     label text NOT NULL,
     action text NOT NULL CHECK (action IN ('delete', 'disconnect', 'revoke')),
     status text NOT NULL DEFAULT 'pending' CHECK (status IN (${list(RESOURCE_STATUSES)})),
     count integer,
     detail text,
     verified_at timestamptz,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS tenant_deletion_resources_job_kind_ref_uq ON tenant_deletion_resources (job_id, kind, ref)`,
];

const ROLLBACK = [
  `DROP TABLE IF EXISTS tenant_deletion_resources`,
  `DROP TABLE IF EXISTS tenant_deletion_jobs`,
  `DROP TABLE IF EXISTS recovery_holds`,
];

const TABLES = ["recovery_holds", "tenant_deletion_jobs", "tenant_deletion_resources"];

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

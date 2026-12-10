/**
 * Lets discovery_executions.mode be 'live': AI Keyword Discovery runs that
 * search Google through the organization's Apify connection
 * (src/lib/discovery/execution/live-keyword.ts, live-runner.ts).
 * Matches src/lib/discovery/execution/schema.ts.
 *
 * Run with:  bun run scripts/add-discovery-live-mode.ts
 *
 * Re-runnable: drops and recreates the one CHECK constraint.
 */
import { Client } from "pg";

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
    await client.query("ALTER TABLE discovery_executions DROP CONSTRAINT IF EXISTS discovery_executions_mode_check");
    await client.query(`ALTER TABLE discovery_executions ADD CONSTRAINT discovery_executions_mode_check
      CHECK (mode IN ('fixture','live') OR (mode = 'live_recovery' AND status = 'completed'))`);
    await client.query("COMMIT");
    const { rows } = await client.query<{ def: string }>(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'discovery_executions_mode_check'`);
    console.log("discovery_executions_mode_check:", rows[0]?.def ?? "MISSING");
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

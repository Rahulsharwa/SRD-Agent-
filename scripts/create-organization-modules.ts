/**
 * Optional modules per organization (Settings → Organization → Modules):
 * which of LinkedIn and WhatsApp it shows. Matches
 * src/lib/modules/schema.ts. No row means every module is at its default
 * (off), so nothing needs seeding.
 *
 * Run with:  bun run scripts/create-organization-modules.ts
 *
 * Re-runnable: every statement is guarded.
 */
import { Client } from "pg";

const statements = [
  `CREATE TABLE IF NOT EXISTS organization_modules (
    organization_id uuid PRIMARY KEY REFERENCES organizations(id),
    modules jsonb NOT NULL DEFAULT '{}',
    updated_by text,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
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
    const { rows } = await client.query<{ n: string }>(`SELECT count(*) AS n FROM organization_modules`);
    console.log("organization_modules ready; rows:", rows[0]?.n);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

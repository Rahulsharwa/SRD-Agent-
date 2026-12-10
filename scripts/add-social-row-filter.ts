/**
 * Adds social_settings.row_filter: which rows of the Baserow content table
 * Social Media works with (filters + limit, src/lib/social/rowFilter.ts).
 * NULL means every row, as before. Matches src/lib/social/schema.ts.
 *
 * Run with:  bun run scripts/add-social-row-filter.ts
 *
 * Additive and re-runnable.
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
    await client.query("ALTER TABLE social_settings ADD COLUMN IF NOT EXISTS row_filter jsonb");
    const { rows } = await client.query<{ present: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'social_settings' AND column_name = 'row_filter') AS present`,
    );
    console.log(`social_settings.row_filter ${rows[0]?.present ? "present" : "MISSING"}`);
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

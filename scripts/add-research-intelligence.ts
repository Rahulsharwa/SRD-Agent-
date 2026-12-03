import { SQL } from "bun";

// bun run scripts/add-research-intelligence.ts: creates lead_research,
// outreach_generation_jobs and outreach_generation_job_items (ADR-006), then
// checks that no row's organization differs from its parent's. Safe to re-run.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
const client = new SQL(process.env.DATABASE_URL, { max: 1, tls: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false } });
try {
  const migration = await Bun.file(new URL("../db/migrations/research-intelligence.sql", import.meta.url)).text();
  await client.begin(async (tx) => { await tx.unsafe(migration); });
  const [check] = await client.unsafe(`
    SELECT
      (SELECT count(*) FROM lead_research r JOIN people p ON p.id = r.person_id WHERE p.organization_id <> r.organization_id)::int AS research_cross,
      (SELECT count(*) FROM outreach_generation_jobs j JOIN outreach_campaigns c ON c.id = j.campaign_id WHERE c.organization_id <> j.organization_id)::int AS job_cross,
      (SELECT count(*) FROM outreach_generation_job_items i JOIN outreach_generation_jobs j ON j.id = i.job_id WHERE j.organization_id <> i.organization_id)::int AS item_cross,
      (SELECT count(*) FROM lead_research)::int AS research`);
  console.log(`lead_research: ${check.research} rows; cross-organization rows: research ${check.research_cross}, jobs ${check.job_cross}, items ${check.item_cross}`);
  if (check.research_cross || check.job_cross || check.item_cross) process.exitCode = 1;
} finally {
  await client.close();
}

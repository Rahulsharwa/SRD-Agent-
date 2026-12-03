import { SQL } from "bun";

// bun run scripts/add-outreach-email-drafts.ts: creates outreach_email_drafts,
// adds outreach_leads.hold_reason and backfills from personalized_drafts, then
// checks that every jsonb draft has its row (ADR-005). Safe to re-run.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
const client = new SQL(process.env.DATABASE_URL, { max: 1, tls: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false } });
try {
  const migration = await Bun.file(new URL("../db/migrations/outreach-email-drafts.sql", import.meta.url)).text();
  await client.begin(async (tx) => { await tx.unsafe(migration); });
  const [check] = await client.unsafe(`
    SELECT
      (SELECT count(*) FROM outreach_leads l CROSS JOIN LATERAL jsonb_array_elements(coalesce(l.personalized_drafts, '[]'::jsonb)) d(draft)
        WHERE d.draft ? 'id' AND NOT EXISTS (SELECT 1 FROM outreach_email_drafts r WHERE r.id = (d.draft->>'id')::uuid))::int AS missing,
      (SELECT count(*) FROM outreach_email_drafts r JOIN outreach_campaigns c ON c.id = r.campaign_id
        WHERE c.organization_id <> r.organization_id)::int AS cross_org,
      (SELECT count(*) FROM outreach_email_drafts)::int AS total`);
  console.log(`outreach_email_drafts: ${check.total} rows, ${check.missing} jsonb drafts missing, ${check.cross_org} cross-organization rows`);
  if (check.missing || check.cross_org) process.exitCode = 1;
} finally {
  await client.close();
}

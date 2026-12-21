import { SQL } from "bun";

// bun --env-file=.env.local run scripts/add-preview-generation-job-kind.ts: V3 preview isolation —
// outreach_generation_jobs.kind may be 'preview' (sample emails for leads a person
// chose on the Preview page, stored as preview_only and never sendable). Safe to re-run.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
const client = new SQL(process.env.DATABASE_URL, { max: 1, tls: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false } });
try {
  await client.begin(async (tx) => {
    await tx.unsafe("SET LOCAL lock_timeout = '5s'");
    await tx.unsafe(`ALTER TABLE outreach_generation_jobs DROP CONSTRAINT IF EXISTS outreach_generation_jobs_kind_check`);
    await tx.unsafe(`ALTER TABLE outreach_generation_jobs ADD CONSTRAINT outreach_generation_jobs_kind_check
      CHECK (kind IN ('generate', 'research', 'preview'))`);
  });
  const [row] = await client.unsafe(`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = 'outreach_generation_jobs_kind_check'`);
  console.log(`outreach_generation_jobs_kind_check: ${row?.definition ?? "MISSING"}`);
  if (!row) process.exitCode = 1;
} finally {
  await client.close();
}

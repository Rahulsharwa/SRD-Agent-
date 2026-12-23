import { SQL } from "bun";

// bun run scripts/add-draft-agent-output.ts: V2.0 email campaigns —
// outreach_email_drafts.agent_output, step 0 (research) and 'preview_only'
// allowed on drafts, and outreach_emails.step_number >= 1
// (db/migrations/v2-agent-output.sql). Safe to re-run. Refuses to add the
// email step check while any email row would break it, and says which.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
const client = new SQL(process.env.DATABASE_URL, { max: 1, tls: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false } });
try {
  const [{ bad }] = await client.unsafe(`SELECT count(*)::int AS bad FROM outreach_emails WHERE step_number < 1`);
  if (bad) throw new Error(`${bad} outreach_emails rows have step_number < 1; resolve them before running this migration.`);
  const migration = await Bun.file(new URL("../db/migrations/v2-agent-output.sql", import.meta.url)).text();
  await client.begin(async (tx) => {
    await tx.unsafe("SET LOCAL lock_timeout = '5s'");
    await tx.unsafe(migration).simple();
  });
  const constraints = await client.unsafe(`
    SELECT conname, pg_get_constraintdef(oid) AS definition, convalidated FROM pg_constraint
    WHERE conname IN ('outreach_email_drafts_step_chk','outreach_email_drafts_status_chk','outreach_email_drafts_content_chk','outreach_emails_step_number_chk')
    ORDER BY conname`);
  const [{ column }] = await client.unsafe(`
    SELECT count(*)::int AS column FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'outreach_email_drafts' AND column_name = 'agent_output'`);
  console.log(`agent_output column: ${column ? "present" : "MISSING"}`);
  for (const row of constraints) console.log(`${row.conname}${row.convalidated ? "" : " (not validated)"}: ${row.definition}`);
  if (!column || constraints.length !== 4 || constraints.some((row: { convalidated: boolean }) => !row.convalidated)) process.exitCode = 1;
} finally {
  await client.close();
}

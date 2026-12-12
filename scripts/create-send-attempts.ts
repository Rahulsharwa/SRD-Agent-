/**
 * Send safety — Phase 6 of docs/baserow-cloud/plan.md (§3.5, §6). Matches
 * src/lib/outreach/schema.ts, src/lib/outreach/sendAttempts.ts and the
 * tenancy registry.
 *
 *   bun run scripts/create-send-attempts.ts             # create + backfill
 *   bun run scripts/create-send-attempts.ts --rollback  # drop (see below)
 *
 * Create: one transaction, every statement guarded, safe to re-run.
 *  - outreach_send_attempts: one row per provider call of a campaign email,
 *    written BEFORE the call (attempt number unique per email): worker, lease
 *    version, provider and provider account (mailbox + a fingerprint of the
 *    key used), idempotency key, payload hash, recipient, first attempt and
 *    `safe_retry_until`, then the outcome (accepted / rejected / uncertain).
 *  - outreach_emails gains `recipient` and `payload_hash` (the frozen payload:
 *    an uncertain send is reconciled or replayed exactly as it was claimed)
 *    and `lease_version`, bumped each time the claim is (re)taken; finishing
 *    a send checks it, so a worker that lost its claim cannot complete it.
 *    Status may now also be `uncertain` and `manual_review`.
 *  - Backfill: recipient from the lead's person for existing rows.
 *
 * Rollback: drops the table and the three columns. `uncertain` rows go back
 * to `scheduled` (what they were before) and `manual_review` rows to
 * `failed` with attempts exhausted, so neither is retried blindly.
 */
import { Client } from "pg";

const STATEMENTS = [
  `ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS recipient text`,
  `ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS payload_hash text`,
  `ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS lease_version bigint NOT NULL DEFAULT 0`,
  `DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'outreach_emails_status_check') THEN
       ALTER TABLE outreach_emails ADD CONSTRAINT outreach_emails_status_check
         CHECK (status IN ('scheduled', 'sent', 'failed', 'uncertain', 'manual_review'));
     END IF;
   END $$`,
  `CREATE INDEX IF NOT EXISTS outreach_emails_unsettled_idx ON outreach_emails (status, created_at)
     WHERE status IN ('scheduled', 'uncertain', 'manual_review')`,

  `CREATE TABLE IF NOT EXISTS outreach_send_attempts (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     email_id uuid NOT NULL REFERENCES outreach_emails(id) ON DELETE CASCADE,
     attempt integer NOT NULL CHECK (attempt > 0),
     kind text NOT NULL DEFAULT 'send' CHECK (kind IN ('send', 'replay')),
     worker text NOT NULL,
     lease_version bigint NOT NULL,
     provider text NOT NULL CHECK (provider IN ('gmail', 'emailit')),
     provider_account_id text NOT NULL,
     idempotency_key text NOT NULL,
     payload_hash text NOT NULL,
     recipient text NOT NULL,
     first_attempt_at timestamptz NOT NULL,
     safe_retry_until timestamptz NOT NULL,
     started_at timestamptz NOT NULL DEFAULT now(),
     finished_at timestamptz,
     provider_status text,
     provider_message_id text,
     error text,
     outcome text CHECK (outcome IS NULL OR outcome IN ('accepted', 'rejected', 'uncertain'))
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS outreach_send_attempts_org_email_attempt_uq
     ON outreach_send_attempts (organization_id, email_id, attempt)`,
  `CREATE INDEX IF NOT EXISTS outreach_send_attempts_org_started_idx ON outreach_send_attempts (organization_id, started_at DESC)`,

  /* ------------------------------------------------------------- backfill */
  `UPDATE outreach_emails e SET recipient = lower(p.email)
   FROM outreach_leads l JOIN people p ON p.id = l.person_id
   WHERE l.id = e.lead_id AND e.recipient IS NULL AND p.email IS NOT NULL`,
];

const TABLES = ["outreach_send_attempts"];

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
    const stats = await client.query<{ status: string; n: string }>(`SELECT status, count(*)::text AS n FROM outreach_emails GROUP BY 1 ORDER BY 1`);
    console.log(`outreach_emails by status: ${stats.rows.map((row) => `${row.status} ${row.n}`).join(", ") || "none"}`);
  });
}

const rollback = [
  `UPDATE outreach_emails SET status = 'scheduled' WHERE status = 'uncertain'`,
  `UPDATE outreach_emails SET status = 'failed', attempts = greatest(attempts, 3),
     error = coalesce(error, 'Delivery could not be confirmed; not sent again to avoid a duplicate') WHERE status = 'manual_review'`,
  `ALTER TABLE outreach_emails DROP CONSTRAINT IF EXISTS outreach_emails_status_check`,
  `DROP INDEX IF EXISTS outreach_emails_unsettled_idx`,
  `DROP TABLE IF EXISTS outreach_send_attempts`,
  `ALTER TABLE outreach_emails DROP COLUMN IF EXISTS lease_version`,
  `ALTER TABLE outreach_emails DROP COLUMN IF EXISTS payload_hash`,
  `ALTER TABLE outreach_emails DROP COLUMN IF EXISTS recipient`,
];

inTransaction(process.argv.includes("--rollback") ? rollback : STATEMENTS)
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });

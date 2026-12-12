/**
 * Campaign revisions — Phase 5 of docs/baserow-cloud/plan.md (§3.4). Matches
 * src/lib/outreach/schema.ts, src/lib/outreach/revisions.ts and the tenancy
 * registry.
 *
 *   bun run scripts/create-campaign-revisions.ts             # create + backfill
 *   bun run scripts/create-campaign-revisions.ts --rollback  # drop (see below)
 *
 * Create: one transaction, every statement guarded, safe to re-run.
 *  - outreach_campaign_revisions: one row per APPROVED strategy revision of an
 *    AI campaign — mode, brief, steps, a snapshot of the campaign's settings,
 *    the audience count and the prompt versions at approval, who approved it.
 *    Append-only (a trigger refuses UPDATE; rows go only with their campaign).
 *    Backfilled from outreach_campaigns.intelligence: the current revision if
 *    approved and every approved entry of its 20-entry history.
 *  - outreach_leads.campaign_revision: the revision the enrollment runs on.
 *    New enrollments are stamped with the campaign's latest approved revision
 *    (trigger). Backfill: the same, so nothing a lead sends changes today.
 *  - outreach_emails.strategy_revision and draft_id: what a send was built
 *    from. Backfilled from the drafts that record the email they became.
 *
 * Rollback: drops the trigger, functions, the table and the three columns.
 * Lost: the revision history beyond the 20 entries kept in the campaign's
 * JSON, and which revision each enrollment and email used. Draft generation
 * then follows the campaign's current revision for every lead, as before.
 */
import { Client } from "pg";

const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS outreach_campaign_revisions (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     campaign_id uuid NOT NULL REFERENCES outreach_campaigns(id) ON DELETE CASCADE,
     revision integer NOT NULL CHECK (revision > 0),
     mode text NOT NULL CHECK (mode IN ('manual', 'automatic')),
     brief jsonb NOT NULL,
     steps jsonb NOT NULL,
     campaign_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
     audience jsonb NOT NULL DEFAULT '{}'::jsonb,
     prompt_versions jsonb NOT NULL DEFAULT '{}'::jsonb,
     approved_by text,
     approved_at timestamptz,
     source text NOT NULL DEFAULT 'approval' CHECK (source IN ('approval', 'backfill')),
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS outreach_campaign_revisions_org_campaign_revision_uq
     ON outreach_campaign_revisions (organization_id, campaign_id, revision)`,
  `CREATE OR REPLACE FUNCTION outreach_campaign_revisions_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
     RAISE EXCEPTION 'outreach_campaign_revisions is append-only; UPDATE is not permitted';
   END $$`,
  `DROP TRIGGER IF EXISTS outreach_campaign_revisions_append_only_trg ON outreach_campaign_revisions`,
  `CREATE TRIGGER outreach_campaign_revisions_append_only_trg BEFORE UPDATE ON outreach_campaign_revisions
     FOR EACH ROW EXECUTE FUNCTION outreach_campaign_revisions_append_only()`,

  `ALTER TABLE outreach_leads ADD COLUMN IF NOT EXISTS campaign_revision integer`,
  `ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS strategy_revision integer`,
  `ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS draft_id uuid REFERENCES outreach_email_drafts(id) ON DELETE SET NULL`,

  /* New enrollments run on the campaign's latest approved revision. */
  `CREATE OR REPLACE FUNCTION outreach_leads_stamp_revision() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
     IF NEW.campaign_revision IS NULL THEN
       SELECT max(r.revision) INTO NEW.campaign_revision FROM outreach_campaign_revisions r WHERE r.campaign_id = NEW.campaign_id;
     END IF;
     RETURN NEW;
   END $$`,
  `DROP TRIGGER IF EXISTS outreach_leads_stamp_revision_trg ON outreach_leads`,
  `CREATE TRIGGER outreach_leads_stamp_revision_trg BEFORE INSERT ON outreach_leads
     FOR EACH ROW EXECUTE FUNCTION outreach_leads_stamp_revision()`,

  /* ------------------------------------------------------------- backfill */
  `INSERT INTO outreach_campaign_revisions
     (organization_id, campaign_id, revision, mode, brief, steps, campaign_snapshot, approved_by, approved_at, source)
   SELECT c.organization_id, c.id, (c.intelligence->>'revision')::int, coalesce(c.intelligence->>'mode', 'manual'),
     c.intelligence->'brief', c.intelligence->'steps',
     jsonb_build_object('name', c.name, 'mailboxIds', to_jsonb(c.mailbox_ids), 'priority', c.priority,
       'scheduling', c.scheduling, 'emailitMailboxId', c.emailit_mailbox_id),
     c.intelligence->>'approvedBy', (c.intelligence->>'approvedAt')::timestamptz, 'backfill'
   FROM outreach_campaigns c
   WHERE c.intelligence IS NOT NULL AND c.intelligence->>'approvedAt' IS NOT NULL
     AND coalesce((c.intelligence->>'revision')::int, 0) > 0
   ON CONFLICT DO NOTHING`,
  `INSERT INTO outreach_campaign_revisions
     (organization_id, campaign_id, revision, mode, brief, steps, approved_at, source)
   SELECT c.organization_id, c.id, (h->>'revision')::int, coalesce(c.intelligence->>'mode', 'manual'),
     h->'brief', h->'steps', (h->>'approvedAt')::timestamptz, 'backfill'
   FROM outreach_campaigns c, jsonb_array_elements(coalesce(c.intelligence->'history', '[]'::jsonb)) h
   WHERE h->>'approvedAt' IS NOT NULL AND coalesce((h->>'revision')::int, 0) > 0
   ON CONFLICT DO NOTHING`,
  `UPDATE outreach_leads l SET campaign_revision = r.revision
   FROM (SELECT campaign_id, max(revision) AS revision FROM outreach_campaign_revisions GROUP BY campaign_id) r
   WHERE r.campaign_id = l.campaign_id AND l.campaign_revision IS NULL`,
  `UPDATE outreach_emails e SET strategy_revision = d.strategy_revision, draft_id = d.id
   FROM outreach_email_drafts d
   WHERE d.sent_email_id = e.id AND e.draft_id IS NULL`,
];

const TABLES = ["outreach_campaign_revisions"];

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
    const stamped = await client.query<{ leads: string; emails: string }>(`SELECT
      (SELECT count(*) FROM outreach_leads WHERE campaign_revision IS NOT NULL)::text AS leads,
      (SELECT count(*) FROM outreach_emails WHERE draft_id IS NOT NULL)::text AS emails`).catch(() => null);
    if (stamped) console.log(`enrollments with a revision ${stamped.rows[0].leads}; emails linked to a draft ${stamped.rows[0].emails}`);
  });
}

const rollback = [
  `DROP TRIGGER IF EXISTS outreach_leads_stamp_revision_trg ON outreach_leads`,
  `DROP FUNCTION IF EXISTS outreach_leads_stamp_revision()`,
  `ALTER TABLE outreach_emails DROP COLUMN IF EXISTS draft_id`,
  `ALTER TABLE outreach_emails DROP COLUMN IF EXISTS strategy_revision`,
  `ALTER TABLE outreach_leads DROP COLUMN IF EXISTS campaign_revision`,
  `DROP TABLE IF EXISTS outreach_campaign_revisions`,
  `DROP FUNCTION IF EXISTS outreach_campaign_revisions_append_only()`,
];

inTransaction(process.argv.includes("--rollback") ? rollback : STATEMENTS)
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });

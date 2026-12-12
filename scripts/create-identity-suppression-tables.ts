/**
 * Lead identities, duplicate reviews, scoped suppression, audit events and
 * per-table freshness — Phase 4 of docs/baserow-cloud/plan.md (§3.3, §3.8,
 * §5.1). Matches src/lib/leads/schema.ts, src/lib/outreach/schema.ts,
 * src/lib/audit/schema.ts, src/lib/baserow/schema.ts and the tenancy registry.
 *
 *   bun run scripts/create-identity-suppression-tables.ts             # create + backfill
 *   bun run scripts/create-identity-suppression-tables.ts --rollback  # drop (see below)
 *
 * Create: one transaction, every statement guarded, safe to re-run.
 *  - lead_identities: one row per identity a person has (email, LinkedIn
 *    slug, name + company). Email and LinkedIn are unique per organization;
 *    name + company is not (it is what duplicate reviews are made from).
 *    Kept in step by triggers on people (insert, and updates of the fields
 *    an identity is made from) and on companies (name / domain), so every
 *    writer — app, import, script — maintains it in the person's own
 *    transaction. Backfilled from people.
 *  - lead_duplicate_reviews: a person whose identity another person already
 *    holds (same name + company; or an email / LinkedIn slug differing only
 *    in case). Opened by the same triggers; backfilled.
 *  - outreach_suppression_list gains scope ('address' | 'person'), the person
 *    a person-scope block belongs to, and its source. Existing rows are
 *    address scope, which is what they always meant.
 *  - audit_events: who changed what (suppression now; credentials, conflict
 *    resolutions and deletions in later phases).
 *  - baserow_tables gains last_reconciled_at, the freshness clock (§5.1).
 *    Nothing sets it before the sync of Phase 7, so nothing pauses yet.
 *
 * Rollback: drops the triggers, functions, the three new tables and the
 * added columns. Lost: identity rows (rebuilt by re-running), open or
 * resolved duplicate reviews, audit events, and which suppression rows were
 * person scope (they stay as address blocks, so nobody becomes mailable).
 */
import { Client } from "pg";

const STATEMENTS = [
  /* ---------------------------------------------------------------- audit */
  `CREATE TABLE IF NOT EXISTS audit_events (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     actor text,
     action text NOT NULL,
     target_type text NOT NULL,
     target_id text,
     details jsonb NOT NULL DEFAULT '{}'::jsonb,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS audit_events_org_created_idx ON audit_events (organization_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS audit_events_org_target_idx ON audit_events (organization_id, target_type, target_id)`,

  /* ---------------------------------------------------------- suppression */
  `ALTER TABLE outreach_suppression_list ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'address'`,
  `ALTER TABLE outreach_suppression_list ADD COLUMN IF NOT EXISTS person_id uuid REFERENCES people(id) ON DELETE SET NULL`,
  `ALTER TABLE outreach_suppression_list ADD COLUMN IF NOT EXISTS source text`,
  `DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'outreach_suppression_list_scope_check') THEN
       ALTER TABLE outreach_suppression_list ADD CONSTRAINT outreach_suppression_list_scope_check
         CHECK (scope IN ('address', 'person'));
     END IF;
   END $$`,
  `CREATE INDEX IF NOT EXISTS outreach_suppression_list_org_person_idx ON outreach_suppression_list (organization_id, person_id) WHERE person_id IS NOT NULL`,

  /* ------------------------------------------------------------ freshness */
  `ALTER TABLE baserow_tables ADD COLUMN IF NOT EXISTS last_reconciled_at timestamptz`,

  /* ----------------------------------------------------------- identities */
  `CREATE TABLE IF NOT EXISTS lead_identities (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
     type text NOT NULL CHECK (type IN ('email', 'linkedin', 'name_company')),
     value text NOT NULL CHECK (length(value) BETWEEN 1 AND 1000),
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS lead_identities_org_type_value_uq ON lead_identities (organization_id, type, value) WHERE type IN ('email', 'linkedin')`,
  `CREATE INDEX IF NOT EXISTS lead_identities_org_type_value_idx ON lead_identities (organization_id, type, value)`,
  `CREATE INDEX IF NOT EXISTS lead_identities_person_idx ON lead_identities (person_id)`,

  `CREATE TABLE IF NOT EXISTS lead_duplicate_reviews (
     organization_id uuid NOT NULL REFERENCES organizations(id),
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
     matched_person_ids uuid[] NOT NULL,
     reason text NOT NULL CHECK (reason IN ('same_name_company', 'same_email', 'same_linkedin')),
     status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'not_duplicate', 'duplicate')),
     resolved_by text,
     resolved_at timestamptz,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS lead_duplicate_reviews_org_person_reason_uq ON lead_duplicate_reviews (organization_id, person_id, reason)`,
  `CREATE INDEX IF NOT EXISTS lead_duplicate_reviews_org_status_idx ON lead_duplicate_reviews (organization_id, status, created_at DESC)`,

  /** The name + company identity of a person: "<name>|<company domain or name>", or null without both. */
  `CREATE OR REPLACE FUNCTION lead_name_company_key(p_full text, p_first text, p_last text, p_company_id uuid, p_raw jsonb)
   RETURNS text LANGUAGE plpgsql STABLE AS $$
   DECLARE v_name text; v_company text;
   BEGIN
     v_name := lower(regexp_replace(btrim(coalesce(nullif(btrim(p_full), ''), concat_ws(' ', nullif(btrim(p_first), ''), nullif(btrim(p_last), '')), '')), '\\s+', ' ', 'g'));
     IF length(v_name) < 3 THEN RETURN NULL; END IF;
     IF p_company_id IS NOT NULL THEN
       SELECT coalesce(nullif(lower(btrim(c.domain)), ''), nullif(lower(regexp_replace(btrim(c.name), '\\s+', ' ', 'g')), '')) INTO v_company FROM companies c WHERE c.id = p_company_id;
     END IF;
     v_company := coalesce(v_company, nullif(lower(regexp_replace(btrim(coalesce(p_raw->>'companyName', p_raw->>'company', '')), '\\s+', ' ', 'g')), ''));
     IF v_company IS NULL THEN RETURN NULL; END IF;
     RETURN left(v_name || '|' || v_company, 1000);
   END $$`,

  /** Rebuilds one person's identities and opens a review when another person already holds one. */
  `CREATE OR REPLACE FUNCTION lead_identities_refresh(p_id uuid) RETURNS void LANGUAGE plpgsql AS $$
   DECLARE p people%ROWTYPE; v_key text; v_inserted int; v_matches uuid[];
   BEGIN
     SELECT * INTO p FROM people WHERE id = p_id;
     IF NOT FOUND THEN RETURN; END IF;
     DELETE FROM lead_identities WHERE person_id = p_id;

     IF nullif(btrim(p.email), '') IS NOT NULL THEN
       INSERT INTO lead_identities (organization_id, person_id, type, value)
       VALUES (p.organization_id, p_id, 'email', left(lower(btrim(p.email)), 1000)) ON CONFLICT DO NOTHING;
       GET DIAGNOSTICS v_inserted = ROW_COUNT;
       IF v_inserted = 0 THEN
         SELECT array_agg(person_id) INTO v_matches FROM lead_identities
          WHERE organization_id = p.organization_id AND type = 'email' AND value = left(lower(btrim(p.email)), 1000) AND person_id <> p_id;
         PERFORM lead_duplicate_review_open(p.organization_id, p_id, v_matches, 'same_email');
       END IF;
     END IF;

     IF nullif(btrim(p.linkedin_url), '') IS NOT NULL THEN
       INSERT INTO lead_identities (organization_id, person_id, type, value)
       VALUES (p.organization_id, p_id, 'linkedin', left(lower(btrim(p.linkedin_url)), 1000)) ON CONFLICT DO NOTHING;
       GET DIAGNOSTICS v_inserted = ROW_COUNT;
       IF v_inserted = 0 THEN
         SELECT array_agg(person_id) INTO v_matches FROM lead_identities
          WHERE organization_id = p.organization_id AND type = 'linkedin' AND value = left(lower(btrim(p.linkedin_url)), 1000) AND person_id <> p_id;
         PERFORM lead_duplicate_review_open(p.organization_id, p_id, v_matches, 'same_linkedin');
       END IF;
     END IF;

     v_key := lead_name_company_key(p.full_name, p.first_name, p.last_name, p.company_id, p.raw);
     IF v_key IS NOT NULL THEN
       INSERT INTO lead_identities (organization_id, person_id, type, value) VALUES (p.organization_id, p_id, 'name_company', v_key);
       -- Only the newer of a pair is reviewed, so one pair makes one review.
       SELECT array_agg(i.person_id ORDER BY i.person_id) INTO v_matches FROM lead_identities i JOIN people o ON o.id = i.person_id
        WHERE i.organization_id = p.organization_id AND i.type = 'name_company' AND i.value = v_key AND i.person_id <> p_id
          AND (o.created_at, o.id) < (p.created_at, p.id);
       IF v_matches IS NOT NULL THEN
         PERFORM lead_duplicate_review_open(p.organization_id, p_id, v_matches, 'same_name_company');
       END IF;
     END IF;
   END $$`,

  /** Opens (or refreshes, while still open) a review; a resolved one is left as the person decided it. */
  `CREATE OR REPLACE FUNCTION lead_duplicate_review_open(p_org uuid, p_id uuid, p_matches uuid[], p_reason text) RETURNS void LANGUAGE plpgsql AS $$
   BEGIN
     IF p_matches IS NULL OR cardinality(p_matches) = 0 THEN RETURN; END IF;
     INSERT INTO lead_duplicate_reviews (organization_id, person_id, matched_person_ids, reason)
     VALUES (p_org, p_id, p_matches, p_reason)
     ON CONFLICT (organization_id, person_id, reason) DO UPDATE
       SET matched_person_ids = EXCLUDED.matched_person_ids, updated_at = now()
       WHERE lead_duplicate_reviews.status = 'open';
   END $$`,

  `CREATE OR REPLACE FUNCTION lead_identities_people_trg() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
     PERFORM lead_identities_refresh(NEW.id);
     RETURN NULL;
   END $$`,
  `CREATE OR REPLACE FUNCTION lead_identities_companies_trg() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
     PERFORM lead_identities_refresh(p.id) FROM people p WHERE p.company_id = NEW.id;
     RETURN NULL;
   END $$`,
  `DROP TRIGGER IF EXISTS lead_identities_people_insert_trg ON people`,
  `CREATE TRIGGER lead_identities_people_insert_trg AFTER INSERT ON people
     FOR EACH ROW EXECUTE FUNCTION lead_identities_people_trg()`,
  `DROP TRIGGER IF EXISTS lead_identities_people_update_trg ON people`,
  `CREATE TRIGGER lead_identities_people_update_trg AFTER UPDATE OF email, linkedin_url, full_name, first_name, last_name, company_id, raw ON people
     FOR EACH ROW WHEN (
       OLD.email IS DISTINCT FROM NEW.email OR OLD.linkedin_url IS DISTINCT FROM NEW.linkedin_url
       OR OLD.full_name IS DISTINCT FROM NEW.full_name OR OLD.first_name IS DISTINCT FROM NEW.first_name
       OR OLD.last_name IS DISTINCT FROM NEW.last_name OR OLD.company_id IS DISTINCT FROM NEW.company_id
       OR OLD.raw->>'companyName' IS DISTINCT FROM NEW.raw->>'companyName' OR OLD.raw->>'company' IS DISTINCT FROM NEW.raw->>'company'
     ) EXECUTE FUNCTION lead_identities_people_trg()`,
  `DROP TRIGGER IF EXISTS lead_identities_companies_update_trg ON companies`,
  `CREATE TRIGGER lead_identities_companies_update_trg AFTER UPDATE OF name, domain ON companies
     FOR EACH ROW WHEN (OLD.name IS DISTINCT FROM NEW.name OR OLD.domain IS DISTINCT FROM NEW.domain)
     EXECUTE FUNCTION lead_identities_companies_trg()`,

  /* ------------------------------------------------------------- backfill */
  // Identities for every person; the oldest holder of a shared email / slug keeps it.
  `INSERT INTO lead_identities (organization_id, person_id, type, value)
   SELECT DISTINCT ON (organization_id, lower(btrim(email))) organization_id, id, 'email', left(lower(btrim(email)), 1000)
     FROM people WHERE nullif(btrim(email), '') IS NOT NULL ORDER BY organization_id, lower(btrim(email)), created_at, id
   ON CONFLICT DO NOTHING`,
  `INSERT INTO lead_identities (organization_id, person_id, type, value)
   SELECT DISTINCT ON (organization_id, lower(btrim(linkedin_url))) organization_id, id, 'linkedin', left(lower(btrim(linkedin_url)), 1000)
     FROM people WHERE nullif(btrim(linkedin_url), '') IS NOT NULL ORDER BY organization_id, lower(btrim(linkedin_url)), created_at, id
   ON CONFLICT DO NOTHING`,
  `INSERT INTO lead_identities (organization_id, person_id, type, value)
   SELECT p.organization_id, p.id, 'name_company', k.key FROM people p
     CROSS JOIN LATERAL (SELECT lead_name_company_key(p.full_name, p.first_name, p.last_name, p.company_id, p.raw) AS key) k
    WHERE k.key IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM lead_identities i WHERE i.person_id = p.id AND i.type = 'name_company')`,
  // Reviews: every holder of a name + company key but the oldest; and case-variant emails / slugs.
  `INSERT INTO lead_duplicate_reviews (organization_id, person_id, matched_person_ids, reason)
   SELECT i.organization_id, i.person_id,
          (SELECT array_agg(o.person_id ORDER BY o.person_id) FROM lead_identities o
            WHERE o.organization_id = i.organization_id AND o.type = 'name_company' AND o.value = i.value AND o.person_id <> i.person_id),
          'same_name_company'
     FROM lead_identities i JOIN people p ON p.id = i.person_id
    WHERE i.type = 'name_company'
      AND EXISTS (SELECT 1 FROM lead_identities o JOIN people op ON op.id = o.person_id
                   WHERE o.organization_id = i.organization_id AND o.type = 'name_company' AND o.value = i.value
                     AND (op.created_at, op.id) < (p.created_at, p.id))
   ON CONFLICT (organization_id, person_id, reason) DO NOTHING`,
  `INSERT INTO lead_duplicate_reviews (organization_id, person_id, matched_person_ids, reason)
   SELECT p.organization_id, p.id, ARRAY[i.person_id], CASE i.type WHEN 'email' THEN 'same_email' ELSE 'same_linkedin' END
     FROM people p JOIN lead_identities i
       ON i.organization_id = p.organization_id
      AND ((i.type = 'email' AND i.value = lower(btrim(p.email))) OR (i.type = 'linkedin' AND i.value = lower(btrim(p.linkedin_url))))
      AND i.person_id <> p.id
   ON CONFLICT (organization_id, person_id, reason) DO NOTHING`,
];

const TABLES = ["audit_events", "lead_identities", "lead_duplicate_reviews"];

async function withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set — check .env.local");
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
  });
}

const rollback = [
  `DROP TRIGGER IF EXISTS lead_identities_people_insert_trg ON people`,
  `DROP TRIGGER IF EXISTS lead_identities_people_update_trg ON people`,
  `DROP TRIGGER IF EXISTS lead_identities_companies_update_trg ON companies`,
  `DROP FUNCTION IF EXISTS lead_identities_people_trg()`,
  `DROP FUNCTION IF EXISTS lead_identities_companies_trg()`,
  `DROP FUNCTION IF EXISTS lead_identities_refresh(uuid)`,
  `DROP FUNCTION IF EXISTS lead_duplicate_review_open(uuid, uuid, uuid[], text)`,
  `DROP FUNCTION IF EXISTS lead_name_company_key(text, text, text, uuid, jsonb)`,
  `DROP TABLE IF EXISTS lead_duplicate_reviews`,
  `DROP TABLE IF EXISTS lead_identities`,
  `DROP TABLE IF EXISTS audit_events`,
  `ALTER TABLE baserow_tables DROP COLUMN IF EXISTS last_reconciled_at`,
  `DROP INDEX IF EXISTS outreach_suppression_list_org_person_idx`,
  `ALTER TABLE outreach_suppression_list DROP CONSTRAINT IF EXISTS outreach_suppression_list_scope_check`,
  `ALTER TABLE outreach_suppression_list DROP COLUMN IF EXISTS source`,
  `ALTER TABLE outreach_suppression_list DROP COLUMN IF EXISTS person_id`,
  `ALTER TABLE outreach_suppression_list DROP COLUMN IF EXISTS scope`,
];

inTransaction(process.argv.includes("--rollback") ? rollback : STATEMENTS)
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });

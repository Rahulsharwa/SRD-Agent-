/** Adds the provider-backed verification ledger for the Baserow CRM. */
import { SQL } from "bun";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required.");
const connection = new SQL(url, { max: 1, tls: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false } });
try {
  await connection`CREATE TABLE IF NOT EXISTS public.imported_lead_verifications (
    organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    origin text NOT NULL, table_id bigint NOT NULL, row_id bigint NOT NULL,
    email_digest text NOT NULL, status text NOT NULL, checked_at timestamptz DEFAULT now() NOT NULL,
    CONSTRAINT imported_lead_verifications_pkey PRIMARY KEY (organization_id, origin, table_id, row_id)
  )`;
  console.log("Imported-lead verification schema is ready.");
} finally {
  await connection.close();
}

/** Apply the Organization Intelligence schema to an existing AgentSDR database. */
import { SQL } from "bun";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required.");
const sql = new SQL(url, { max: 1, tls: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false } });

try {
  await sql.begin(async (tx) => {
    await tx`SET LOCAL lock_timeout = '5s'`;
    await tx`CREATE TABLE IF NOT EXISTS public.organization_profile_versions (
      organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
      version integer NOT NULL,
      profile jsonb NOT NULL,
      approved_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
      approved_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT organization_profile_versions_pkey PRIMARY KEY (organization_id, version),
      CONSTRAINT organization_profile_versions_version_check CHECK (version > 0)
    )`;
  });
  console.log("Organization Intelligence schema is ready.");
} finally {
  await sql.close();
}

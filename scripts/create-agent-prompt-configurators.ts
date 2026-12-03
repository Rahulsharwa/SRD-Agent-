/** Adds agent prompt versions and sandbox execution history to an existing database. */
import { SQL } from "bun";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required.");
const connection = new SQL(url, { max: 1, tls: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false } });

try {
  await connection.begin(async (tx) => {
    await tx`SET LOCAL lock_timeout = '5s'`;
    await tx`CREATE TABLE IF NOT EXISTS public.agent_prompt_versions (
      organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
      agent text NOT NULL, version integer NOT NULL, system_prompt text NOT NULL, user_prompt text NOT NULL, summary text NOT NULL,
      created_by uuid REFERENCES public.users(id) ON DELETE SET NULL, created_at timestamptz DEFAULT now() NOT NULL,
      approved_by uuid REFERENCES public.users(id) ON DELETE SET NULL, approved_at timestamptz,
      published_by uuid REFERENCES public.users(id) ON DELETE SET NULL, published_at timestamptz,
      CONSTRAINT agent_prompt_versions_pkey PRIMARY KEY (organization_id, agent, version)
    )`;
    await tx`CREATE INDEX IF NOT EXISTS agent_prompt_versions_org_published_idx ON public.agent_prompt_versions (organization_id, agent, published_at)`;
    await tx`CREATE TABLE IF NOT EXISTS public.agent_prompt_runs (
      id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
      agent text NOT NULL, purpose text NOT NULL, prompt_version integer, profile_version integer,
      model text NOT NULL, status text NOT NULL, started_at timestamptz DEFAULT now() NOT NULL, finished_at timestamptz
    )`;
    await tx`CREATE INDEX IF NOT EXISTS agent_prompt_runs_org_agent_idx ON public.agent_prompt_runs (organization_id, agent, started_at)`;
  });
  console.log("Agent prompt configurator schema is ready.");
} finally {
  await connection.close();
}

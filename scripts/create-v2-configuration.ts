/**
 * Adds AgentSDR V2 configuration to an existing database.
 * Run with: bun run scripts/create-v2-configuration.ts
 */
import { SQL } from "bun";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set.");
const connection = new SQL(url, { max: 1, tls: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false } });

try {
  await connection.begin(async (transaction) => {
    await transaction`SET LOCAL lock_timeout = '5s'`;
    await transaction`CREATE TABLE IF NOT EXISTS public.agent_workflow_versions (
      organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
      agent_id text NOT NULL,
      version integer NOT NULL,
      status text NOT NULL,
      graph jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT agent_workflow_versions_pkey PRIMARY KEY (organization_id, agent_id, version),
      CONSTRAINT agent_workflow_versions_status_check CHECK (status IN ('draft', 'published')),
      CONSTRAINT agent_workflow_versions_version_check CHECK (version > 0),
      CONSTRAINT agent_workflow_versions_agent_check CHECK (agent_id IN ('first-outreach', 'follow-up', 'reply-management'))
    )`;
    await transaction`CREATE INDEX IF NOT EXISTS agent_workflow_versions_organization_idx ON public.agent_workflow_versions (organization_id)`;
    await transaction`CREATE TABLE IF NOT EXISTS public.lead_discovery_searches (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
      kind text NOT NULL,
      criteria jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT lead_discovery_searches_kind_check CHECK (kind IN ('saved', 'preview'))
    )`;
    await transaction`CREATE INDEX IF NOT EXISTS lead_discovery_searches_organization_idx ON public.lead_discovery_searches (organization_id, kind, created_at)`;
  });
  console.log("AgentSDR V2 configuration tables are ready.");
} finally {
  await connection.close();
}

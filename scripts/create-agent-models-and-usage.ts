/** Adds model history and API usage events to an existing AgentSDR database. */
import { SQL } from "bun";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required.");
const connection = new SQL(url, { max: 1, tls: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false } });

try {
  await connection.begin(async (tx) => {
    await tx`SET LOCAL lock_timeout = '5s'`;
    await tx`CREATE TABLE IF NOT EXISTS public.agent_model_versions (
      organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
      agent text NOT NULL,
      version integer NOT NULL,
      settings jsonb NOT NULL,
      saved_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
      saved_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT agent_model_versions_pkey PRIMARY KEY (organization_id, agent, version)
    )`;
    await tx`CREATE TABLE IF NOT EXISTS public.api_usage_events (
      id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
      provider text NOT NULL, action text NOT NULL, agent text, model text, lead_id text, campaign_id text,
      execution_id text, request_id text, prompt_version integer, profile_version integer,
      input_tokens integer, output_tokens integer, reasoning_tokens integer, cached_tokens integer, total_tokens integer,
      credits numeric, actual_cost numeric(20,10), estimated_cost numeric(20,10), currency text, pricing_snapshot jsonb,
      latency_ms integer NOT NULL, http_status integer, status text NOT NULL, error_code text, retry_count integer DEFAULT 0 NOT NULL,
      occurred_at timestamptz DEFAULT now() NOT NULL
    )`;
    await tx`CREATE INDEX IF NOT EXISTS api_usage_events_org_date_idx ON public.api_usage_events (organization_id, occurred_at)`;
    await tx`CREATE INDEX IF NOT EXISTS api_usage_events_org_provider_date_idx ON public.api_usage_events (organization_id, provider, occurred_at)`;
    await tx`CREATE INDEX IF NOT EXISTS api_usage_events_org_agent_date_idx ON public.api_usage_events (organization_id, agent, occurred_at)`;
    await tx`CREATE INDEX IF NOT EXISTS api_usage_events_org_campaign_date_idx ON public.api_usage_events (organization_id, campaign_id, occurred_at)`;
    await tx`CREATE INDEX IF NOT EXISTS api_usage_events_org_execution_idx ON public.api_usage_events (organization_id, execution_id)`;
  });
  console.log("Model configuration and API usage schema are ready.");
} finally {
  await connection.close();
}

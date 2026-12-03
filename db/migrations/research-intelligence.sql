-- Unified research store and server-side bulk generation (Phase 4, ADR-006).
-- lead_research: one row per research subject in an organization — a person
-- (People and CRM leads, subject_key person:<uuid>) or an imported Baserow row
-- (baserow:<tableRef>:<rowId>, a read-only mirror: Baserow stays the source of
-- truth for imported leads). Additive only: earlier code ignores these tables.
CREATE TABLE IF NOT EXISTS public.lead_research (
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_key text NOT NULL,
  person_id uuid REFERENCES public.people(id) ON DELETE CASCADE,
  origin text NOT NULL CHECK (origin IN ('agent','baserow')),
  status text NOT NULL CHECK (status IN ('complete','partial','failed')),
  report jsonb,
  sources jsonb NOT NULL DEFAULT '[]'::jsonb,
  facts jsonb NOT NULL DEFAULT '[]'::jsonb,
  confidence text CHECK (confidence IN ('High','Medium','Low')),
  confidence_score integer CHECK (confidence_score BETWEEN 0 AND 100),
  verification text NOT NULL DEFAULT 'needs_review' CHECK (verification IN ('verified','needs_review','rejected')),
  verified_by uuid,
  verified_at timestamptz,
  verified_digest text,
  verification_notes jsonb NOT NULL DEFAULT '[]'::jsonb,
  digest text NOT NULL,
  email_digest text,
  email_status text,
  email_checked_at timestamptz,
  researched_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  model text,
  execution_id uuid,
  agent_prompt_version integer,
  task_prompt_version integer,
  profile_version integer,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, subject_key)
);
CREATE INDEX IF NOT EXISTS lead_research_person_idx ON public.lead_research (organization_id, person_id);
CREATE INDEX IF NOT EXISTS lead_research_review_idx ON public.lead_research (organization_id, verification, expires_at);

-- Bulk generation (or research) for a campaign, run by the server worker.
CREATE TABLE IF NOT EXISTS public.outreach_generation_jobs (
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES public.outreach_campaigns(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('generate','research')),
  status text NOT NULL CHECK (status IN ('queued','running','cancelling','cancelled','completed','failed')),
  steps integer[] NOT NULL,
  concurrency integer NOT NULL DEFAULT 3 CHECK (concurrency BETWEEN 1 AND 8),
  total integer NOT NULL DEFAULT 0,
  created_by uuid,
  organization_name text NOT NULL DEFAULT '',
  last_error text,
  heartbeat_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- One unfinished job of each kind per campaign.
CREATE UNIQUE INDEX IF NOT EXISTS outreach_generation_jobs_active_uq
  ON public.outreach_generation_jobs (campaign_id, kind) WHERE status IN ('queued','running','cancelling');
CREATE INDEX IF NOT EXISTS outreach_generation_jobs_campaign_idx
  ON public.outreach_generation_jobs (organization_id, campaign_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.outreach_generation_job_items (
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  job_id uuid NOT NULL REFERENCES public.outreach_generation_jobs(id) ON DELETE CASCADE,
  lead_id uuid NOT NULL REFERENCES public.outreach_leads(id) ON DELETE CASCADE,
  step integer NOT NULL CHECK (step BETWEEN 0 AND 8),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','review','failed','skipped')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, lead_id, step)
);
CREATE INDEX IF NOT EXISTS outreach_generation_job_items_due_idx
  ON public.outreach_generation_job_items (job_id, status, next_attempt_at);
CREATE INDEX IF NOT EXISTS outreach_generation_job_items_org_idx
  ON public.outreach_generation_job_items (organization_id, job_id);

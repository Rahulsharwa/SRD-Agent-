-- Personalized campaign emails as rows (Phase 3, ADR-005). Each lead and
-- sequence step has at most one live draft (ready / approved / needs_review)
-- and at most one generation in flight. Failed and replaced versions stay as
-- history. outreach_leads.personalized_drafts is still written in the same
-- transaction while this rolls out, so the previous code remains a valid
-- rollback target.
CREATE TABLE IF NOT EXISTS public.outreach_email_drafts (
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  id uuid PRIMARY KEY,
  campaign_id uuid NOT NULL REFERENCES public.outreach_campaigns(id) ON DELETE CASCADE,
  lead_id uuid NOT NULL REFERENCES public.outreach_leads(id) ON DELETE CASCADE,
  step integer NOT NULL CHECK (step BETWEEN 1 AND 8),
  strategy_revision integer NOT NULL,
  cache_key text NOT NULL,
  status text NOT NULL CHECK (status IN ('generating','ready','approved','needs_review','failed','superseded','sent')),
  subject text,
  body text,
  evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
  agent text,
  agent_prompt_version integer,
  task_prompt_version integer,
  profile_version integer,
  model text,
  execution_id uuid,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  next_attempt_at timestamptz,
  generated_at timestamptz,
  approved_at timestamptz,
  approved_by uuid,
  edited_by uuid,
  sent_email_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status IN ('generating','failed','superseded') OR (subject IS NOT NULL AND body IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS outreach_email_drafts_live_uq
  ON public.outreach_email_drafts (lead_id, step) WHERE status IN ('ready','approved','needs_review');
CREATE UNIQUE INDEX IF NOT EXISTS outreach_email_drafts_generating_uq
  ON public.outreach_email_drafts (lead_id, step) WHERE status = 'generating';
CREATE INDEX IF NOT EXISTS outreach_email_drafts_campaign_idx
  ON public.outreach_email_drafts (organization_id, campaign_id, step, status);
CREATE INDEX IF NOT EXISTS outreach_email_drafts_due_idx
  ON public.outreach_email_drafts (organization_id, status, next_attempt_at);

ALTER TABLE public.outreach_leads ADD COLUMN IF NOT EXISTS hold_reason text;

-- Backfill: per lead and step, the newest jsonb draft (first in the array)
-- becomes live (approved when it was approved), older versions superseded.
INSERT INTO public.outreach_email_drafts (organization_id, id, campaign_id, lead_id, step, strategy_revision, cache_key, status,
  subject, body, evidence, generated_at, approved_at, approved_by, created_at, updated_at)
SELECT c.organization_id, (d.draft->>'id')::uuid, l.campaign_id, l.id, (d.draft->>'step')::int,
  coalesce((c.intelligence->>'revision')::int, 0), d.draft->>'cacheKey',
  CASE WHEN row_number() OVER (PARTITION BY l.id, d.draft->>'step' ORDER BY d.position) > 1 THEN 'superseded'
       WHEN d.draft->>'approvedAt' IS NOT NULL THEN 'approved' ELSE 'ready' END,
  d.draft->>'subject', d.draft->>'body', coalesce(d.draft->'evidence', '[]'::jsonb),
  (d.draft->>'generatedAt')::timestamptz, (d.draft->>'approvedAt')::timestamptz,
  CASE WHEN d.draft->>'approvedBy' ~* '^[0-9a-f-]{36}$' THEN (d.draft->>'approvedBy')::uuid END,
  coalesce((d.draft->>'generatedAt')::timestamptz, now()), now()
FROM public.outreach_leads l
JOIN public.outreach_campaigns c ON c.id = l.campaign_id
CROSS JOIN LATERAL jsonb_array_elements(coalesce(l.personalized_drafts, '[]'::jsonb)) WITH ORDINALITY AS d(draft, position)
WHERE d.draft ? 'id' AND d.draft ? 'step' AND d.draft ? 'subject' AND d.draft ? 'body'
ON CONFLICT (id) DO NOTHING;

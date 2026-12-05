CREATE TABLE IF NOT EXISTS public.discovery_search_identities (
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  fingerprint text NOT NULL CHECK (length(fingerprint) = 64),
  kind text NOT NULL CHECK (kind IN ('keyword','company')),
  original jsonb NOT NULL,
  normalized jsonb NOT NULL,
  PRIMARY KEY (organization_id, fingerprint)
);

CREATE TABLE IF NOT EXISTS public.discovery_search_history (
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  fingerprint text NOT NULL,
  campaign_id uuid NOT NULL,
  revision integer NOT NULL,
  event_key text NOT NULL,
  execution_id uuid,
  state text NOT NULL CHECK (state IN ('approved','partial','completed','exhausted')),
  details jsonb NOT NULL DEFAULT '{"pages":[]}',
  occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, fingerprint, campaign_id, revision, event_key),
  FOREIGN KEY (organization_id, fingerprint) REFERENCES public.discovery_search_identities (organization_id, fingerprint),
  CONSTRAINT discovery_search_history_config_fk FOREIGN KEY (organization_id, campaign_id, revision) REFERENCES public.discovery_config_versions (organization_id, campaign_id, revision),
  FOREIGN KEY (organization_id, execution_id) REFERENCES public.discovery_executions (organization_id, id),
  CHECK ((state = 'approved') = (execution_id IS NULL))
);
CREATE INDEX IF NOT EXISTS discovery_search_history_latest ON public.discovery_search_history (organization_id, fingerprint, occurred_at DESC);

CREATE TABLE IF NOT EXISTS public.discovery_recommendation_sets (
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  id uuid PRIMARY KEY,
  campaign_id uuid NOT NULL,
  revision integer NOT NULL,
  prompt_version integer,
  profile_version integer,
  model_version integer,
  model text NOT NULL,
  provider text NOT NULL,
  requested_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT discovery_recommendation_sets_config_fk FOREIGN KEY (organization_id, campaign_id, revision) REFERENCES public.discovery_config_versions (organization_id, campaign_id, revision)
);
CREATE INDEX IF NOT EXISTS discovery_recommendation_history ON public.discovery_recommendation_sets (organization_id, campaign_id, created_at DESC);

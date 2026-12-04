CREATE TABLE IF NOT EXISTS public.discovery_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  method text NOT NULL,
  name text NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  approval_status text NOT NULL DEFAULT 'draft',
  approved_revision integer,
  approved_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  discovery_status text NOT NULL DEFAULT 'not_started',
  enrichment_status text NOT NULL DEFAULT 'not_started',
  synchronization_status text NOT NULL DEFAULT 'not_started',
  research_status text NOT NULL DEFAULT 'not_started',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT discovery_campaigns_org_id_uq UNIQUE (organization_id, id),
  CONSTRAINT discovery_campaign_method_ck CHECK (method IN ('keyword','company','profile')),
  CONSTRAINT discovery_campaign_revision_ck CHECK (revision > 0),
  CONSTRAINT discovery_campaign_approval_ck CHECK (approval_status IN ('draft','awaiting_approval','approved') AND (
    (approval_status = 'approved' AND approved_revision IS NOT NULL AND approved_revision = revision AND approved_at IS NOT NULL)
    OR (approval_status <> 'approved' AND approved_revision IS NULL AND approved_at IS NULL)
  ))
);
CREATE INDEX IF NOT EXISTS discovery_campaigns_org_updated_idx ON public.discovery_campaigns (organization_id, updated_at, id);

CREATE TABLE IF NOT EXISTS public.discovery_config_versions (
  organization_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  revision integer NOT NULL,
  config jsonb NOT NULL,
  created_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT discovery_config_versions_pk PRIMARY KEY (organization_id, campaign_id, revision),
  CONSTRAINT discovery_config_versions_campaign_fk FOREIGN KEY (organization_id, campaign_id) REFERENCES public.discovery_campaigns(organization_id, id),
  CONSTRAINT discovery_config_version_revision_ck CHECK (revision > 0)
);

DO $$
BEGIN
  ALTER TABLE public.discovery_config_versions
    ADD CONSTRAINT discovery_config_versions_org_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id);
EXCEPTION WHEN duplicate_object THEN
  NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.protect_discovery_config_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.organization_id = OLD.organization_id AND NEW.campaign_id = OLD.campaign_id
    AND NEW.revision = OLD.revision AND NEW.config = OLD.config AND NEW.created_at = OLD.created_at
    AND (NEW.created_by IS NOT DISTINCT FROM OLD.created_by OR NEW.created_by IS NULL) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Discovery configuration revisions are immutable' USING ERRCODE = '23514';
END;
$$;
DROP TRIGGER IF EXISTS discovery_config_version_immutable ON public.discovery_config_versions;
CREATE TRIGGER discovery_config_version_immutable BEFORE UPDATE OR DELETE ON public.discovery_config_versions
FOR EACH ROW EXECUTE FUNCTION public.protect_discovery_config_version();

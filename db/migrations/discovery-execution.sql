CREATE TABLE IF NOT EXISTS public.discovery_executions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  campaign_id uuid NOT NULL,
  revision integer NOT NULL,
  request_key uuid NOT NULL,
  mode text NOT NULL DEFAULT 'fixture' CHECK (mode = 'fixture'),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','paused','cancelling','cancelled','completed','failed','reconciling')),
  budget_micros bigint CHECK (budget_micros >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, campaign_id, request_key),
  FOREIGN KEY (organization_id, campaign_id, revision)
    REFERENCES public.discovery_config_versions (organization_id, campaign_id, revision)
);
CREATE UNIQUE INDEX IF NOT EXISTS discovery_one_active_execution ON public.discovery_executions (campaign_id)
  WHERE status IN ('queued','running','paused','cancelling','reconciling','failed');
CREATE INDEX IF NOT EXISTS discovery_execution_history ON public.discovery_executions (organization_id, campaign_id, created_at DESC);

-- These are operational identity reservations. They do not create a People or CRM row.
CREATE TABLE IF NOT EXISTS public.discovery_identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  person_id uuid,
  legacy_crm_id uuid,
  enrichment_job_id uuid,
  UNIQUE (organization_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS discovery_identity_person ON public.discovery_identities (organization_id, person_id) WHERE person_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS discovery_identity_legacy ON public.discovery_identities (organization_id, legacy_crm_id) WHERE legacy_crm_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS public.discovery_identity_keys (
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  key_hash text NOT NULL CHECK (length(key_hash) = 64),
  identity_id uuid,
  deleted boolean NOT NULL DEFAULT false,
  PRIMARY KEY (organization_id, key_hash),
  FOREIGN KEY (organization_id, identity_id) REFERENCES public.discovery_identities (organization_id, id),
  CHECK (deleted OR identity_id IS NOT NULL)
);
CREATE TABLE IF NOT EXISTS public.discovery_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  execution_id uuid NOT NULL,
  position integer NOT NULL CHECK (position > 0),
  source_ref text NOT NULL,
  reference text,
  candidate jsonb NOT NULL,
  normalized_result jsonb,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','reserved','in_flight','reconciling','completed','skipped','failed','cancelled')),
  disposition text,
  identity_id uuid,
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  operation_version integer NOT NULL DEFAULT 1 CHECK (operation_version > 0),
  lease_token uuid,
  lease_until timestamptz,
  provider_ref text,
  estimate_micros bigint CHECK (estimate_micros >= 0),
  held_micros bigint NOT NULL DEFAULT 0 CHECK (held_micros >= 0),
  settled_micros bigint CHECK (settled_micros >= 0),
  released_micros bigint NOT NULL DEFAULT 0 CHECK (released_micros >= 0),
  UNIQUE (organization_id, id),
  UNIQUE (execution_id, position),
  UNIQUE (execution_id, source_ref),
  FOREIGN KEY (organization_id, execution_id) REFERENCES public.discovery_executions (organization_id, id),
  FOREIGN KEY (organization_id, identity_id) REFERENCES public.discovery_identities (organization_id, id),
  CHECK ((lease_token IS NULL) = (lease_until IS NULL)),
  CHECK (held_micros = 0 OR status IN ('reserved','in_flight','reconciling'))
);
DO $$
BEGIN
  ALTER TABLE public.discovery_identities ADD CONSTRAINT discovery_identity_job_fk FOREIGN KEY (organization_id, enrichment_job_id)
    REFERENCES public.discovery_batches (organization_id, id);
EXCEPTION WHEN duplicate_object THEN NULL;
END;
$$;

CREATE TABLE IF NOT EXISTS public.discovery_checkpoints (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  execution_id uuid NOT NULL,
  batch_id uuid,
  actor_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  event text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, execution_id) REFERENCES public.discovery_executions (organization_id, id),
  FOREIGN KEY (organization_id, batch_id) REFERENCES public.discovery_batches (organization_id, id)
);
CREATE INDEX IF NOT EXISTS discovery_checkpoint_history ON public.discovery_checkpoints (organization_id, execution_id, id DESC);
CREATE TABLE IF NOT EXISTS public.discovery_attributions (
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  execution_id uuid NOT NULL,
  source_ref text NOT NULL,
  reference text,
  identity_id uuid,
  disposition text NOT NULL,
  discovered_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, execution_id, source_ref),
  FOREIGN KEY (organization_id, execution_id) REFERENCES public.discovery_executions (organization_id, id),
  FOREIGN KEY (organization_id, identity_id) REFERENCES public.discovery_identities (organization_id, id)
);

-- Keep only hashed identity evidence when existing contacts are hard-deleted.
CREATE OR REPLACE FUNCTION public.discovery_record_deleted_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  identity_key text;
  evidence text[];
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('discovery-identity:' || OLD.organization_id::text, 0));
  IF TG_TABLE_NAME = 'people' THEN
    evidence := ARRAY['email:' || lower(btrim(OLD.email)), 'linkedin:' || OLD.linkedin_url];
  ELSE
    evidence := ARRAY['email:' || lower(btrim(OLD.email))];
  END IF;
  EXECUTE format(
    'UPDATE %I.discovery_identity_keys k SET deleted = true FROM %I.discovery_identities i
       WHERE i.organization_id = $1 AND i.%I = $2 AND k.organization_id = i.organization_id AND k.identity_id = i.id',
    TG_TABLE_SCHEMA, TG_TABLE_SCHEMA, CASE WHEN TG_TABLE_NAME = 'people' THEN 'person_id' ELSE 'legacy_crm_id' END
  ) USING OLD.organization_id, OLD.id;
  FOREACH identity_key IN ARRAY evidence LOOP
    IF identity_key IS NOT NULL THEN
      EXECUTE format(
        'INSERT INTO %I.discovery_identity_keys (organization_id, key_hash, deleted) VALUES ($1, $2, true)
         ON CONFLICT (organization_id, key_hash) DO UPDATE SET deleted = true', TG_TABLE_SCHEMA
      ) USING OLD.organization_id, encode(sha256(convert_to(identity_key, 'UTF8')), 'hex');
    END IF;
  END LOOP;
  RETURN OLD;
END;
$$;
DROP TRIGGER IF EXISTS discovery_people_deleted ON public.people;
CREATE TRIGGER discovery_people_deleted AFTER DELETE ON public.people
  FOR EACH ROW EXECUTE FUNCTION public.discovery_record_deleted_identity();
DROP TRIGGER IF EXISTS discovery_legacy_crm_deleted ON public.crm_leads;
CREATE TRIGGER discovery_legacy_crm_deleted AFTER DELETE ON public.crm_leads
  FOR EACH ROW EXECUTE FUNCTION public.discovery_record_deleted_identity();

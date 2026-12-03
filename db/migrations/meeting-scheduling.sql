ALTER TABLE public.crm_meetings DROP CONSTRAINT IF EXISTS crm_meetings_provider_chk;
ALTER TABLE public.crm_meetings ADD CONSTRAINT crm_meetings_provider_chk CHECK (provider IN ('calcom', 'calendly', 'google'));
ALTER TABLE public.crm_meetings ADD COLUMN IF NOT EXISTS provider_target text,
  ADD COLUMN IF NOT EXISTS join_url text, ADD COLUMN IF NOT EXISTS reschedule_url text,
  ADD COLUMN IF NOT EXISTS meeting_timezone text;

CREATE TABLE IF NOT EXISTS public.meeting_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  record_id uuid NOT NULL REFERENCES public.crm_records(id) ON DELETE CASCADE,
  enrollment_id uuid,
  provider text NOT NULL CHECK (provider IN ('calendly','google')),
  target text NOT NULL,
  email text NOT NULL,
  timezone text NOT NULL,
  slots jsonb NOT NULL,
  selected jsonb,
  status text NOT NULL CHECK (status IN ('proposed','link','submitting','uncertain','booked','closed')),
  confirmed_by text,
  provider_uid text,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS meeting_proposals_pending_uq
  ON public.meeting_proposals (organization_id, record_id)
  WHERE status IN ('proposed','link','submitting','uncertain','booked');

ALTER TABLE public.meeting_proposals ADD COLUMN IF NOT EXISTS crm_sync text;

ALTER TABLE public.outreach_campaigns ADD COLUMN IF NOT EXISTS scheduling jsonb;

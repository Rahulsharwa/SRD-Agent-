ALTER TABLE public.outreach_campaigns ADD COLUMN IF NOT EXISTS intelligence jsonb;
ALTER TABLE public.outreach_leads ADD COLUMN IF NOT EXISTS personalized_drafts jsonb;

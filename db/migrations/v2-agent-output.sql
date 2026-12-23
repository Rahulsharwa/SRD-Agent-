-- AgentSDR V2.0 email campaigns (docs/email/v2-compatibility.md §5, §10).
-- 1. outreach_email_drafts.agent_output: the validated V2 agent output for a
--    draft (Agent 01's research plan at step 0; Agents 02/03's sales
--    intelligence and technique audit). Body_HTML is never stored here.
-- 2. Step 0 is the enrollment's V2 research row and carries no email, so the
--    step range starts at 0 and a step-0 row needs no subject/body.
-- 3. 'preview_only': a V2 draft generated while send prerequisites are
--    missing. It is never queued.
-- 4. outreach_emails.step_number >= 1: research can never become an email.
-- Additive and re-runnable; legacy rows satisfy every new constraint.
ALTER TABLE public.outreach_email_drafts ADD COLUMN IF NOT EXISTS agent_output jsonb;

DO $$
DECLARE c record;
BEGIN
  -- The original inline checks were unnamed; replace them by definition.
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.outreach_email_drafts'::regclass AND contype = 'c'
      AND conname NOT IN ('outreach_email_drafts_step_chk', 'outreach_email_drafts_status_chk', 'outreach_email_drafts_content_chk')
      AND (pg_get_constraintdef(oid) ~ 'step >= 1' OR pg_get_constraintdef(oid) ~ '''generating''::text')
  LOOP
    EXECUTE format('ALTER TABLE public.outreach_email_drafts DROP CONSTRAINT %I', c.conname);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'outreach_email_drafts_step_chk') THEN
    ALTER TABLE public.outreach_email_drafts ADD CONSTRAINT outreach_email_drafts_step_chk CHECK (step BETWEEN 0 AND 8);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'outreach_email_drafts_status_chk') THEN
    ALTER TABLE public.outreach_email_drafts ADD CONSTRAINT outreach_email_drafts_status_chk
      CHECK (status IN ('generating','ready','approved','needs_review','failed','superseded','sent','preview_only'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'outreach_email_drafts_content_chk') THEN
    ALTER TABLE public.outreach_email_drafts ADD CONSTRAINT outreach_email_drafts_content_chk
      CHECK (step = 0 OR status IN ('generating','failed','superseded') OR (subject IS NOT NULL AND body IS NOT NULL));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'outreach_emails_step_number_chk') THEN
    ALTER TABLE public.outreach_emails ADD CONSTRAINT outreach_emails_step_number_chk CHECK (step_number >= 1) NOT VALID;
    ALTER TABLE public.outreach_emails VALIDATE CONSTRAINT outreach_emails_step_number_chk;
  END IF;
END $$;

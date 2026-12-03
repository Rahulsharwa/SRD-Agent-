/** Adds Initial Outreach settings, research approvals, and immutable email versions. */
import { SQL } from "bun";
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required.");
const connection = new SQL(url, { max: 1, tls: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false } });
try {
  await connection.begin(async (tx) => {
    await tx`SET LOCAL lock_timeout = '5s'`;
    await tx`CREATE TABLE IF NOT EXISTS public.initial_outreach_settings (
      organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
      scope text NOT NULL, mode text NOT NULL,
      CONSTRAINT initial_outreach_settings_organization_id_scope_pk PRIMARY KEY (organization_id, scope)
    )`;
    await tx`CREATE TABLE IF NOT EXISTS public.initial_research_approvals (
      organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
      lead_key text NOT NULL, digest text NOT NULL,
      approved_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
      approved_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT initial_research_approvals_organization_id_lead_key_pk PRIMARY KEY (organization_id, lead_key)
    )`;
    await tx`CREATE TABLE IF NOT EXISTS public.initial_outreach_emails (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
      lead_key text NOT NULL, version integer NOT NULL, research_digest text NOT NULL, recipient text NOT NULL,
      content jsonb NOT NULL, choice jsonb NOT NULL, sender text NOT NULL, campaign_id uuid,
      status text NOT NULL DEFAULT 'draft', created_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
      approved_by uuid REFERENCES public.users(id) ON DELETE SET NULL, created_at timestamptz NOT NULL DEFAULT now(),
      approved_at timestamptz, attempted_at timestamptz, final_content jsonb, provider_id text, message_id text,
      thread_id text, provider_status text, provider_created_at text, encrypted_receipt text, synced_at timestamptz
    )`;
    await tx`CREATE UNIQUE INDEX IF NOT EXISTS initial_outreach_lead_version_uq ON public.initial_outreach_emails (organization_id, lead_key, version)`;
    await tx`CREATE UNIQUE INDEX IF NOT EXISTS initial_outreach_recipient_send_uq ON public.initial_outreach_emails (organization_id, recipient)
      WHERE status IN ('sending', 'accepted', 'delivered', 'bounced', 'uncertain', 'failed')`;
    await tx`CREATE UNIQUE INDEX IF NOT EXISTS initial_outreach_lead_send_uq ON public.initial_outreach_emails (organization_id, lead_key)
      WHERE status IN ('sending', 'accepted', 'delivered', 'bounced', 'uncertain', 'failed')`;
    await tx`CREATE INDEX IF NOT EXISTS initial_outreach_provider_id_idx ON public.initial_outreach_emails (organization_id, provider_id)`;
  });
  console.log("Initial Outreach schema ready.");
} finally { await connection.close(); }

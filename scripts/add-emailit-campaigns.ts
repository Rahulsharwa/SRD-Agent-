import { SQL } from "bun";
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required.");
const sql = new SQL(url, { max: 1, tls: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false } });
try {
  await sql.begin(async (tx) => {
    await tx`ALTER TABLE outreach_mailboxes ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'gmail'`;
    await tx`ALTER TABLE outreach_campaigns ADD COLUMN IF NOT EXISTS emailit_mailbox_id uuid REFERENCES outreach_mailboxes(id) ON DELETE RESTRICT,
        ADD COLUMN IF NOT EXISTS emailit_approval text`;
    await tx`ALTER TABLE outreach_leads ADD COLUMN IF NOT EXISTS emailit_consent jsonb, ADD COLUMN IF NOT EXISTS emailit_route uuid,
        ADD COLUMN IF NOT EXISTS emailit_reply_category text`;
    await tx`CREATE UNIQUE INDEX IF NOT EXISTS outreach_leads_emailit_route_uq ON outreach_leads (emailit_route)`;
    await tx`ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS emailit_message_id text, ADD COLUMN IF NOT EXISTS emailit_status text,
        ADD COLUMN IF NOT EXISTS emailit_opened_at timestamptz, ADD COLUMN IF NOT EXISTS emailit_clicked_at timestamptz,
        ADD COLUMN IF NOT EXISTS body_html text, ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 1`;
    await tx`CREATE INDEX IF NOT EXISTS outreach_emails_emailit_id_idx ON outreach_emails (emailit_message_id) WHERE emailit_message_id IS NOT NULL`;
    await tx`ALTER TABLE crm_webhook_events ADD COLUMN IF NOT EXISTS provider_event_key text, ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS retry_at timestamptz`;
    await tx`CREATE UNIQUE INDEX IF NOT EXISTS crm_webhook_events_provider_key_uq ON crm_webhook_events (organization_id, provider_event_key)`;
    await tx`CREATE TABLE IF NOT EXISTS outreach_emailit_connections (
      mailbox_id uuid PRIMARY KEY REFERENCES outreach_mailboxes(id) ON DELETE CASCADE, name text NOT NULL, workspace_id text,
      inbound_domain text NOT NULL, reply_to text, encrypted_credentials text NOT NULL, webhook_id text,
      api_verified boolean NOT NULL DEFAULT false, sending_verified boolean NOT NULL DEFAULT false, dns_verified boolean NOT NULL DEFAULT false,
      received_at timestamptz, webhook_at timestamptz, verified_at timestamptz
    )`;
  });
} finally { await sql.close(); }

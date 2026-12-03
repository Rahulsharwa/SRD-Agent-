import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId } from "@/lib/tenancy/scope";

export async function emailitCampaignAnalytics(campaignId: string) {
  const [row] = await db.execute<Record<string, number>>(sql`
    with leads as (
      select l.id, l.person_id from outreach_leads l join outreach_campaigns c on c.id = l.campaign_id
      where c.organization_id = ${currentOrganizationId()} and c.id = ${campaignId} and c.emailit_mailbox_id is not null
    ), outbound as (
      select count(*) filter (where e.status = 'sent' and e.emailit_message_id is not null)::int as "Emails submitted",
        count(*) filter (where e.emailit_status = 'delivered')::int as "Delivered",
        count(*) filter (where e.status = 'failed' or e.emailit_status in ('failed','suppressed'))::int as "Failed",
        count(*) filter (where e.emailit_status = 'bounced')::int as "Bounced",
        count(distinct e.lead_id) filter (where e.emailit_opened_at is not null)::int as "Unique tracked opens",
        count(distinct e.lead_id) filter (where e.emailit_clicked_at is not null)::int as "Unique tracked clicks",
        count(*) filter (where e.emailit_status = 'complained')::int as "Complaints",
        count(distinct e.lead_id) filter (where e.emailit_message_id is not null)::int as recipients
      from outreach_emails e join leads l on e.lead_id = l.id
    ), received as (
      select m.sent_at, l.id, m.raw->>'category' as category from crm_messages m
      join crm_leads i on i.id = m.lead_id and i.organization_id = ${currentOrganizationId()}
      join leads l on l.id::text = m.raw->>'enrollmentId'
      where m.direction = 'inbound' and m.raw->>'provider' = 'emailit'
    ), inbound as (
      select count(*)::int as "Incoming emails", count(distinct id)::int as "Unique contacts who replied",
        count(*) filter (where category = 'human')::int as "Human replies",
        count(*) filter (where category in ('out_of_office','automatic_response'))::int as "Automatic replies",
        count(*) filter (where category = 'unsubscribe')::int as "Unsubscribes",
        count(distinct id) filter (where category = 'human')::int as humans
      from received
    ), qualified as (
      select count(distinct l.id) filter (where r.category_key in ('interested','customer'))::int as "Positive contacts",
        count(distinct l.id) filter (where s.key in ('meeting_request','meeting_requested','meeting_booked'))::int as "Meeting requests",
        count(distinct d.id) filter (where d.status = 'awaiting_review')::int as "Pending reply approvals"
      from leads l join crm_conversations conv on conv.provider_thread_id = 'emailit:' || l.id::text
        and conv.organization_id = ${currentOrganizationId()}
      join crm_records r on r.id = conv.crm_record_id
      left join crm_subcategories s on s.id = r.subcategory_id
      left join crm_drafts d on d.conversation_id = conv.id
    ), response_time as (
      select round(avg(extract(epoch from (h.reply - f.sent)))/60)::int as "Average human response minutes"
      from (select id, min(sent_at) as reply from received where category = 'human' group by id) h
      join (select e.lead_id, min(e.sent_at) as sent from outreach_emails e join leads l on l.id = e.lead_id
        where e.emailit_message_id is not null group by e.lead_id) f on f.lead_id = h.id where h.reply >= f.sent
    ) select outbound.*, inbound.*, qualified.*, response_time.*,
      coalesce(round(inbound.humans * 100.0 / nullif(outbound.recipients, 0), 1)::float,0) as "Human reply rate (%)",
      coalesce(round(qualified."Positive contacts" * 100.0 / nullif(outbound.recipients, 0), 1)::float,0) as "Positive reply rate (%)"
      from outbound, inbound, qualified, response_time
  `);
  const { recipients: _recipients, humans: _humans, ...metrics } = row;
  return metrics;
}

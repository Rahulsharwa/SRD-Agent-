import "server-only";

import { sql } from "drizzle-orm";
import { organizationTimeZone } from "@/lib/analytics/metrics.server";
import { db } from "@/lib/db";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import { emailDays, type EmailDay } from "./emailStats";

/**
 * This organization's Emailit delivery for the last `days` days, by day in
 * its time zone, from tables that already exist (no new bookkeeping):
 * sends from outreach_emails (step 1 = first touch, later = follow-ups),
 * delivered / bounced / replies / unsubscribes from campaign_daily_metrics,
 * complaints from email_events, uncertain sends from outreach_send_attempts.
 * Only campaigns that send through Emailit count.
 */
export async function emailitDays(days = 14): Promise<EmailDay[]> {
  const org = currentOrganizationId();
  const timeZone = await organizationTimeZone();
  const [{ today }] = await db.execute<{ today: string }>(sql`select to_char((now() at time zone ${timeZone})::date, 'YYYY-MM-DD') as today`);
  const since = sql`((now() at time zone ${timeZone})::date - ${days - 1}::int)`;
  const day = (column: ReturnType<typeof sql>) => sql`to_char((${column} at time zone ${timeZone})::date, 'YYYY-MM-DD')`;

  const rows = await db.execute<{ day: string } & Record<string, number>>(sql`
    select ${day(sql`e.sent_at`)} as day,
      count(*) filter (where e.step_number = 1)::int as "firstTouch",
      count(*) filter (where e.step_number > 1)::int as "followUps"
    from outreach_emails e
    join outreach_leads l on l.id = e.lead_id
    join outreach_campaigns c on c.id = l.campaign_id
    where c.organization_id = ${org} and e.status = 'sent' and e.emailit_message_id is not null
      and (e.sent_at at time zone ${timeZone})::date >= ${since}
    group by 1`);
  const metrics = await db.execute<{ day: string; delivered: number; bounced: number; replies: number; unsubscribes: number }>(sql`
    select to_char(m.day, 'YYYY-MM-DD') as day, sum(m.delivered)::int as delivered, sum(m.bounces)::int as bounced,
      sum(m.replies)::int as replies, sum(m.unsubscribes)::int as unsubscribes
    from campaign_daily_metrics m
    join outreach_campaigns c on c.id = m.campaign_id
    where m.organization_id = ${org} and c.organization_id = ${org} and m.channel = 'email'
      and c.emailit_mailbox_id is not null and m.day >= ${since}
    group by 1`);
  const complaints = await db.execute<{ day: string; complaints: number }>(sql`
    select ${day(sql`occurred_at`)} as day, count(*)::int as complaints
    from email_events
    where organization_id = ${org} and provider = 'emailit' and type = 'complained'
      and (occurred_at at time zone ${timeZone})::date >= ${since}
    group by 1`);
  const uncertain = await db.execute<{ day: string; uncertain: number }>(sql`
    select ${day(sql`started_at`)} as day, count(*)::int as uncertain
    from outreach_send_attempts
    where organization_id = ${org} and provider = 'emailit' and outcome = 'uncertain'
      and (started_at at time zone ${timeZone})::date >= ${since}
    group by 1`);

  return emailDays(today, days, [...rows, ...metrics, ...complaints, ...uncertain]);
}

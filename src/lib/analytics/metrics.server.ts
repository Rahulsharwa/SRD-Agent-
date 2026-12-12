import "server-only";

import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { channelRules } from "@/lib/channels/rules.server";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import { daysBetween, METRIC_KEYS, POSITIVE_CATEGORY_KEYS, type DayMetrics } from "./rules";

/**
 * campaign_daily_metrics and api_usage_daily, computed from their
 * authoritative sources (plan §3.7) for a range of days in the organization's
 * time zone. One function writes them, under a per-organization lock, so the
 * event path (a day moved by a late event), the frequent refresh and the
 * nightly rebuild always agree: a row is the sources' truth for that day.
 *
 *   sent              outreach_emails status 'sent', by sent_at
 *   delivered         email_engagement.first_delivered_at
 *   unique opens/clicks  email_engagement.first_opened_at / first_clicked_at
 *   bounces           first 'bounced' email_event per email
 *   replies           an inbound email message from the person, attributed to
 *                     the latest email sent to them before it; once per email
 *   positive replies  those replies whose current classification is positive
 *   unsubscribes      suppressions with reason 'unsubscribed', attributed to
 *                     the latest email sent to that person before it
 *   meetings          crm_meetings by booked_at, attributed the same way; one
 *                     cancelled before it started does not count
 *
 * Only the email channel has a source today; the table is keyed by channel so
 * the others can join without a change of shape.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;

export async function organizationTimeZone(): Promise<string> {
  try { return (await channelRules("general")).timeZone || "UTC"; } catch { return "UTC"; }
}

/** One writer at a time per organization (event path, refresh, rebuild). */
export async function lockAnalytics(tx: Executor) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`analytics:${currentOrganizationId()}`}, 0))`);
}

type Row = { campaignId: string; day: string } & DayMetrics;

const bounds = (from: string, to: string, timeZone: string) => ({
  lo: sql`((${from}::date)::timestamp at time zone ${timeZone})`,
  hi: sql`(((${to}::date) + 1)::timestamp at time zone ${timeZone})`,
});

/** What the sources say, per (campaign, day) with any activity. */
export async function computeCampaignDays(tx: Executor, range: { from: string; to: string; timeZone: string; campaignIds?: string[] }): Promise<Row[]> {
  const org = currentOrganizationId();
  const { lo, hi } = bounds(range.from, range.to, range.timeZone);
  const only = range.campaignIds ? sql`and c.id = any(${`{${range.campaignIds.join(",")}}`}::uuid[])` : sql``;
  const rows = await tx.execute<{ campaign_id: string; day: string; metric: string; n: number }>(sql`
    with camp as (select c.id from outreach_campaigns c where c.organization_id = ${org} ${only}),
    sent_all as (
      select e.id as email_id, l.campaign_id, l.person_id, e.sent_at
        from outreach_emails e join outreach_leads l on l.id = e.lead_id
        join outreach_campaigns c on c.id = l.campaign_id and c.organization_id = ${org}
       where e.status = 'sent' and e.sent_at is not null and e.sent_at < ${hi}
    ),
    inbound as (
      select m.id, m.person_id, m.sent_at from crm_conversation_messages m
        join crm_conversations v on v.id = m.conversation_id and v.organization_id = ${org}
       where m.direction = 'inbound' and m.channel = 'email' and m.sent_at < ${hi}
    ),
    attributed as (
      select i.id as message_id, i.sent_at,
             (select s.email_id from sent_all s where s.person_id = i.person_id and s.sent_at <= i.sent_at order by s.sent_at desc, s.email_id desc limit 1) as email_id
        from inbound i
    ),
    first_reply as (
      select distinct on (a.email_id) a.email_id, a.message_id, a.sent_at from attributed a
       where a.email_id is not null order by a.email_id, a.sent_at, a.message_id
    ),
    positive as (
      select f.email_id, f.sent_at from first_reply f
       where (select k.applied_category_key from crm_classifications k
               where k.message_id = f.message_id and k.status in ('auto_applied', 'accepted', 'overridden')
               order by k.created_at desc limit 1) = any(${`{${POSITIVE_CATEGORY_KEYS.join(",")}}`}::text[])
    ),
    bounced as (
      select ev.email_id, ev.campaign_id, min(ev.occurred_at) as at from email_events ev
       where ev.organization_id = ${org} and ev.type = 'bounced' group by ev.email_id, ev.campaign_id
    ),
    facts as (
      select s.campaign_id, s.sent_at as at, 'sent' as metric from sent_all s
      union all select g.campaign_id, g.first_delivered_at, 'delivered' from email_engagement g where g.organization_id = ${org} and g.first_delivered_at is not null
      union all select g.campaign_id, g.first_opened_at, 'uniqueOpens' from email_engagement g where g.organization_id = ${org} and g.first_opened_at is not null
      union all select g.campaign_id, g.first_clicked_at, 'uniqueClicks' from email_engagement g where g.organization_id = ${org} and g.first_clicked_at is not null
      union all select b.campaign_id, b.at, 'bounces' from bounced b
      union all select s.campaign_id, f.sent_at, 'replies' from first_reply f join sent_all s on s.email_id = f.email_id
      union all select s.campaign_id, p.sent_at, 'positiveReplies' from positive p join sent_all s on s.email_id = p.email_id
      union all select (select s.campaign_id from sent_all s
                         where (s.person_id = u.person_id or s.person_id in (select p.id from people p where p.organization_id = ${org} and lower(p.email) = lower(u.email)))
                           and s.sent_at <= u.created_at order by s.sent_at desc limit 1), u.created_at, 'unsubscribes'
                  from outreach_suppression_list u
                 where u.organization_id = ${org} and u.reason = 'unsubscribed' and u.created_at >= ${lo} and u.created_at < ${hi}
      union all select (select s.campaign_id from sent_all s where s.person_id = mt.person_id and s.sent_at <= mt.booked_at order by s.sent_at desc limit 1), mt.booked_at, 'meetings'
                  from crm_meetings mt
                 where mt.organization_id = ${org} and mt.booked_at >= ${lo} and mt.booked_at < ${hi}
                   and not (mt.cancelled_at is not null and mt.cancelled_at < mt.start_at)
    )
    select f.campaign_id, to_char((f.at at time zone ${range.timeZone})::date, 'YYYY-MM-DD') as day, f.metric, count(*)::int as n
      from facts f join camp on camp.id = f.campaign_id
     where f.at >= ${lo} and f.at < ${hi}
     group by 1, 2, 3`);
  const out = new Map<string, Row>();
  for (const r of rows) {
    const key = `${r.campaign_id}|${r.day}`;
    const row = out.get(key) ?? { campaignId: r.campaign_id, day: r.day, ...Object.fromEntries(METRIC_KEYS.map((k) => [k, 0])) as DayMetrics };
    if ((METRIC_KEYS as readonly string[]).includes(r.metric)) row[r.metric as keyof DayMetrics] = r.n;
    out.set(key, row);
  }
  return [...out.values()];
}

const COLUMNS: Record<keyof DayMetrics, string> = {
  sent: "sent", delivered: "delivered", uniqueOpens: "unique_opens", uniqueClicks: "unique_clicks", replies: "replies",
  positiveReplies: "positive_replies", bounces: "bounces", unsubscribes: "unsubscribes", meetings: "meetings",
};

/**
 * Makes campaign_daily_metrics equal the sources for [from, to]: rows written
 * where they differ, rows with no activity left set to zero (never deleted, so
 * Baserow keeps its row). Takes the organization's analytics lock: call it
 * inside a transaction.
 */
export async function refreshCampaignDays(tx: Tx, range: { from: string; to: string; timeZone: string; campaignIds?: string[] }): Promise<{ written: number; zeroed: number }> {
  await lockAnalytics(tx);
  const org = currentOrganizationId();
  const computed = await computeCampaignDays(tx, range);
  let written = 0;
  for (const row of computed) {
    const values = METRIC_KEYS.map((k) => sql`${row[k]}`);
    const result = await tx.execute(sql`
      insert into campaign_daily_metrics (organization_id, campaign_id, channel, day, ${sql.raw(METRIC_KEYS.map((k) => COLUMNS[k]).join(", "))})
      values (${org}, ${row.campaignId}, 'email', ${row.day}::date, ${sql.join(values, sql`, `)})
      on conflict (organization_id, campaign_id, channel, day) do update set
        ${sql.raw(METRIC_KEYS.map((k) => `${COLUMNS[k]} = excluded.${COLUMNS[k]}`).join(", "))}, computed_at = now(), updated_at = now()
      where (${sql.raw(METRIC_KEYS.map((k) => `campaign_daily_metrics.${COLUMNS[k]}`).join(", "))})
        is distinct from (${sql.raw(METRIC_KEYS.map((k) => `excluded.${COLUMNS[k]}`).join(", "))})
      returning 1`);
    written += result.length;
  }
  const keep = computed.map((r) => `${r.campaignId}|${r.day}`);
  const only = range.campaignIds ? sql`and campaign_id = any(${`{${range.campaignIds.join(",")}}`}::uuid[])` : sql``;
  const zeroed = await tx.execute(sql`
    update campaign_daily_metrics set ${sql.raw(METRIC_KEYS.map((k) => `${COLUMNS[k]} = 0`).join(", "))}, computed_at = now(), updated_at = now()
     where organization_id = ${org} and channel = 'email' and day between ${range.from}::date and ${range.to}::date ${only}
       and not ((campaign_id::text || '|' || to_char(day, 'YYYY-MM-DD')) = any(${`{${keep.join(",")}}`}::text[]))
       and (${sql.raw(METRIC_KEYS.map((k) => COLUMNS[k]).join(" + "))}) > 0
    returning 1`);
  return { written, zeroed: zeroed.length };
}

/** api_usage_daily equal to api_usage_events for [from, to]. */
export async function refreshApiUsageDays(tx: Tx, range: { from: string; to: string; timeZone: string }): Promise<{ written: number; zeroed: number }> {
  await lockAnalytics(tx);
  const org = currentOrganizationId();
  const { lo, hi } = bounds(range.from, range.to, range.timeZone);
  const written = await tx.execute(sql`
    insert into api_usage_daily (organization_id, day, provider, action, requests, errors, cost_usd)
    select ${org}, (occurred_at at time zone ${range.timeZone})::date, provider, action, count(*)::int,
           count(*) filter (where status not in ('success', 'completed', 'fixture_completed'))::int,
           coalesce(sum(coalesce(actual_cost, estimated_cost, 0)) filter (where currency is null or currency = 'USD'), 0)
      from api_usage_events
     where organization_id = ${org} and occurred_at >= ${lo} and occurred_at < ${hi}
     group by 2, 3, 4
    on conflict (organization_id, day, provider, action) do update set
      requests = excluded.requests, errors = excluded.errors, cost_usd = excluded.cost_usd, computed_at = now(), updated_at = now()
    where (api_usage_daily.requests, api_usage_daily.errors, api_usage_daily.cost_usd) is distinct from (excluded.requests, excluded.errors, excluded.cost_usd)
    returning 1`);
  const zeroed = await tx.execute(sql`
    update api_usage_daily d set requests = 0, errors = 0, cost_usd = 0, computed_at = now(), updated_at = now()
     where d.organization_id = ${org} and d.day between ${range.from}::date and ${range.to}::date and d.requests > 0
       and not exists (select 1 from api_usage_events e where e.organization_id = ${org} and e.provider = d.provider and e.action = d.action
                         and e.occurred_at >= ((d.day)::timestamp at time zone ${range.timeZone}) and e.occurred_at < ((d.day + 1)::timestamp at time zone ${range.timeZone}))
    returning 1`);
  return { written: written.length, zeroed: zeroed.length };
}

/** Rebuilds every analytics roll-up of the current organization for [from, to]. */
export async function rebuildAnalytics(range: { from: string; to: string }) {
  if (daysBetween(range.from, range.to).length === 0) throw new Error("The range is empty.");
  const timeZone = await organizationTimeZone();
  return db.transaction(async (tx) => {
    const campaigns = await refreshCampaignDays(tx, { ...range, timeZone });
    const usage = await refreshApiUsageDays(tx, { ...range, timeZone });
    return { campaigns, usage };
  });
}

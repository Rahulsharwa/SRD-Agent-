import "server-only";

import { and, desc, eq, gte, lt, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { apiUsageEvents as events } from "./schema";

export const USAGE_VIEWS = { overview: "Overview", model: "AI Model Analytics", provider: "Integration Analytics", agent: "Agent Analytics" } as const;
export type UsageView = keyof typeof USAGE_VIEWS;
const DAY = 86_400_000;

export function usageDates(period: string, start?: string, end?: string, now = new Date()) {
  const midnight = new Date(now);
  midnight.setUTCHours(0, 0, 0, 0);
  const fromString = (value?: string) => {
    if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value ? parsed : null;
  };
  if (period === "custom") {
    const from = fromString(start);
    const to = fromString(end);
    if (from && to && from <= to && to.valueOf() - from.valueOf() <= 365 * DAY) return { from, before: new Date(to.valueOf() + DAY) };
  }
  const days = period === "today" || period === "yesterday" ? 1 : period === "30d" ? 30 : 7;
  const before = new Date(midnight.valueOf() + (period === "yesterday" ? 0 : DAY));
  return { from: new Date(before.valueOf() - DAY * days), before };
}

export async function apiUsageReport(filters: {
  period: string; start?: string; end?: string; provider?: string; agent?: string; model?: string; campaign?: string; view: UsageView;
}) {
  const { from, before } = usageDates(filters.period, filters.start, filters.end);
  const conditions: SQL[] = [inOrg(events), gte(events.occurredAt, from), lt(events.occurredAt, before)];
  if (filters.provider) conditions.push(eq(events.provider, filters.provider));
  if (filters.agent) conditions.push(eq(events.agent, filters.agent));
  if (filters.model) conditions.push(eq(events.model, filters.model));
  if (filters.campaign) conditions.push(eq(events.campaignId, filters.campaign));
  const scope = and(...conditions);

  const total = {
    calls: sql<number>`count(*) filter (where ${events.status} <> 'blocked')::int`,
    blocked: sql<number>`count(*) filter (where ${events.status} = 'blocked')::int`,
    successful: sql<number>`count(*) filter (where ${events.status} = 'success')::int`,
    tokens: sql<string | null>`sum(${events.totalTokens})::text`,
    cost: sql<string | null>`sum(${events.actualCost}) filter (where ${events.currency} = 'USD')::text`,
    estimated: sql<string | null>`sum(${events.estimatedCost}) filter (where ${events.currency} = 'USD')::text`,
    // Providers that bill in their own credits and report no price (SignalHire, EmailVerify).
    credits: sql<string | null>`sum(${events.credits})::text`,
  };
  const group = filters.view === "model" ? sql<string>`coalesce(${events.model}, '(no model)')`
    : filters.view === "provider" ? sql<string>`${events.provider}`
    : filters.view === "agent" ? sql<string>`coalesce(${events.agent}, '(unassigned)')`
    : sql<string>`to_char(${events.occurredAt} at time zone 'UTC', 'YYYY-MM-DD')`;
  const byMonth = sql<string>`to_char(${events.occurredAt} at time zone 'UTC', 'YYYY-MM')`;
  const [metrics, grouped, monthly, recent] = await Promise.all([
    db.select({
      ...total,
      openRouterCost: sql<string | null>`sum(${events.actualCost}) filter (where ${events.currency} = 'USD' and ${events.provider} = 'openrouter')::text`,
      integrationCost: sql<string | null>`sum(${events.actualCost}) filter (where ${events.currency} = 'USD' and ${events.provider} <> 'openrouter')::text`,
      latency: sql<number | null>`round(avg(${events.latencyMs}))::int`,
    }).from(events).where(scope),
    db.select({ group, ...total }).from(events).where(scope).groupBy(group).orderBy(desc(group)).limit(366),
    db.select({ month: byMonth, ...total }).from(events).where(scope).groupBy(byMonth).orderBy(desc(byMonth)).limit(13),
    db.select({
      id: events.id, provider: events.provider, action: events.action, agent: events.agent, model: events.model,
      requestId: events.requestId, status: events.status, httpStatus: events.httpStatus, actualCost: events.actualCost,
      totalTokens: events.totalTokens, latencyMs: events.latencyMs, occurredAt: events.occurredAt,
    }).from(events).where(scope).orderBy(desc(events.occurredAt), desc(events.id)).limit(50),
  ]);
  return { metrics: metrics[0], grouped, monthly, recent };
}

/** Cost divided by a count; null when either is missing (no division by zero, no made-up price). */
export function perUnit(cost: string | null, count: number) {
  const value = Number(cost);
  return cost !== null && Number.isFinite(value) && count > 0 ? value / count : null;
}

/**
 * Cost per result in a date range: spend (reported cost, else the estimate)
 * per campaign with the leads it was spent on and the meetings booked in the
 * same range with that campaign's people, and the same three overall. A
 * meeting counts for every campaign its person was in.
 */
export async function costPerResult(period: string, start?: string, end?: string) {
  const dates = usageDates(period, start, end);
  const from = sql`${dates.from.toISOString()}::timestamptz`;
  const before = sql`${dates.before.toISOString()}::timestamptz`;
  const org = sql`${currentOrganizationId()}::uuid`;
  const inRange = sql`organization_id = ${org} and occurred_at >= ${from} and occurred_at < ${before}`;
  const [campaigns, [totals]] = await Promise.all([
    db.execute<{ campaignId: string; name: string | null; cost: string | null; credits: string | null; leads: number; meetings: number }>(sql`
      with spend as (
        select campaign_id, (sum(coalesce(actual_cost, estimated_cost)) filter (where currency = 'USD'))::text as cost,
          sum(credits)::text as credits, count(distinct lead_id)::int as leads
        from api_usage_events where ${inRange} and campaign_id is not null group by campaign_id
      ), meetings as (
        select c.id::text as campaign_id, count(distinct m.id)::int as n
        from crm_meetings m
        join outreach_leads l on l.person_id = m.person_id
        join outreach_campaigns c on c.id = l.campaign_id and c.organization_id = ${org}
        where m.organization_id = ${org} and m.booked_at >= ${from} and m.booked_at < ${before}
        group by 1
      )
      select s.campaign_id as "campaignId", coalesce(oc.name, dc.name) as name, s.cost, s.credits, s.leads, coalesce(mt.n, 0)::int as meetings
      from spend s
      left join outreach_campaigns oc on oc.organization_id = ${org} and oc.id::text = s.campaign_id
      left join discovery_campaigns dc on dc.organization_id = ${org} and dc.id::text = s.campaign_id
      left join meetings mt on mt.campaign_id = s.campaign_id
      order by s.cost::numeric desc nulls last
      limit 50`),
    db.execute<{ cost: string | null; credits: string | null; leads: number; meetings: number }>(sql`
      select (select (sum(coalesce(actual_cost, estimated_cost)) filter (where currency = 'USD'))::text from api_usage_events where ${inRange}) as cost,
        (select sum(credits)::text from api_usage_events where ${inRange}) as credits,
        (select count(distinct lead_id)::int from api_usage_events where ${inRange} and lead_id is not null) as leads,
        (select count(*)::int from crm_meetings where organization_id = ${org} and booked_at >= ${from} and booked_at < ${before}) as meetings`),
  ]);
  return { campaigns: [...campaigns], totals: totals ?? { cost: null, credits: null, leads: 0, meetings: 0 } };
}

export async function generationUsage(requestId: string) {
  const [row] = await db.select({
    actualCost: events.actualCost, inputTokens: events.inputTokens, outputTokens: events.outputTokens, reasoningTokens: events.reasoningTokens,
  }).from(events).where(and(inOrg(events), eq(events.provider, "openrouter"), eq(events.requestId, requestId)))
    .orderBy(desc(events.occurredAt)).limit(1);
  return row ?? null;
}

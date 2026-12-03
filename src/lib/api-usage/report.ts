import "server-only";

import { and, desc, eq, gte, lt, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { inOrg } from "@/lib/tenancy/scope";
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

export async function generationUsage(requestId: string) {
  const [row] = await db.select({
    actualCost: events.actualCost, inputTokens: events.inputTokens, outputTokens: events.outputTokens, reasoningTokens: events.reasoningTokens,
  }).from(events).where(and(inOrg(events), eq(events.provider, "openrouter"), eq(events.requestId, requestId)))
    .orderBy(desc(events.occurredAt)).limit(1);
  return row ?? null;
}

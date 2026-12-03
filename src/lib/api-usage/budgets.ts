import "server-only";

import { and, eq, gte, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { gridProviders } from "@/lib/grid/schema";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { budgetKey, budgetRulesSchema, budgetWindow, type BudgetRule, type BudgetStatus } from "./budget-config";
import { apiUsageEvents as events } from "./schema";

const KEY = "api-usage-budgets";
const scope = () => and(inOrg(gridProviders), eq(gridProviders.key, KEY));

export class ApiBudgetExceeded extends Error {}
export class InvalidBudgetAction extends Error {}

function parse(config?: Record<string, unknown>) {
  const parsed = budgetRulesSchema.safeParse(config?.rules);
  const resumes = config?.resumes && typeof config.resumes === "object" ? config.resumes as Record<string, unknown> : {};
  return { rules: parsed.success ? parsed.data : [], resumes };
}

async function usage(rule: BudgetRule, now: Date) {
  const [{ spent }] = await db.select({
    spent: sql<string | null>`sum(coalesce(${events.actualCost}, ${events.estimatedCost}))::text`,
  }).from(events).where(and(
    inOrg(events), eq(events.currency, "USD"), gte(events.occurredAt, budgetWindow(rule.period, now)),
    rule.scope === "provider" ? eq(events.provider, rule.target) : undefined,
    rule.scope === "agent" ? eq(events.agent, rule.target) : undefined,
  ));
  return Number(spent ?? 0);
}

export async function budgetStatuses(): Promise<BudgetStatus[]> {
  const [row] = await db.select({ config: gridProviders.config }).from(gridProviders).where(scope());
  const { rules, resumes } = parse(row?.config);
  const now = new Date();
  return Promise.all(rules.map(async (rule) => {
    const key = budgetKey(rule);
    return { ...rule, key, spent: await usage(rule, now), resumed: resumes[key] === budgetWindow(rule.period, now).toISOString() };
  }));
}

export async function saveBudgetRules(rules: BudgetRule[]) {
  const config = { rules };
  await db.insert(gridProviders).values({
    organizationId: currentOrganizationId(), key: KEY, name: "API usage budgets", config, enabled: false,
  }).onConflictDoUpdate({ target: [gridProviders.organizationId, gridProviders.key], set: { config, updatedAt: new Date() } });
  return budgetStatuses();
}

export async function resumeBudget(key: string) {
  const status = (await budgetStatuses()).find((item) => item.key === key && item.action === "approval");
  if (!status || status.spent < status.limit) throw new InvalidBudgetAction("An approval budget must reach its limit before it can be resumed.");
  const checkedAt = new Date();
  await db.transaction(async (tx) => {
    const [row] = await tx.select({ config: gridProviders.config }).from(gridProviders).where(scope()).for("update");
    const { rules, resumes } = parse(row?.config);
    const rule = rules.find((item) => budgetKey(item) === key && item.action === "approval");
    const now = new Date();
    if (!rule || rule.limit !== status.limit || +budgetWindow(rule.period, checkedAt) !== +budgetWindow(rule.period, now)) {
      throw new InvalidBudgetAction("The budget changed. Reload and review the current period.");
    }
    await tx.update(gridProviders).set({
      config: { rules, resumes: { ...resumes, [key]: budgetWindow(rule.period, now).toISOString() } }, updatedAt: now,
    }).where(scope());
  });
  return budgetStatuses();
}

export async function enforceInferenceBudget(provider: string, agent?: string | null) {
  const [row] = await db.select({ config: gridProviders.config }).from(gridProviders).where(scope());
  const { rules, resumes } = parse(row?.config);
  const now = new Date();
  for (const rule of rules) {
    const matches = rule.scope === "all" || (rule.scope === "provider" && rule.target === provider)
      || (rule.scope === "agent" && rule.target === agent);
    if (rule.action === "notify" || (!matches && rule.action !== "pause_ai")) continue;
    if (rule.action === "approval" && resumes[budgetKey(rule)] === budgetWindow(rule.period, now).toISOString()) continue;
    if (await usage(rule, now) >= rule.limit) throw new ApiBudgetExceeded("AI execution is paused by an API usage budget.");
  }
}

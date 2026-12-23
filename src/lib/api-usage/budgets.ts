import "server-only";

import { and, eq, gte, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { gridProviders } from "@/lib/grid/schema";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import {
  budgetKey, budgetRulesSchema, budgetUnit, budgetWindow, platformCapUsd, ruleRefuses,
  type BudgetedCall, type BudgetRule, type BudgetStatus,
} from "./budget-config";
import { apiUsageEvents as events } from "./schema";

const KEY = "api-usage-budgets";
const scope = () => and(inOrg(gridProviders), eq(gridProviders.key, KEY));

export class ApiBudgetExceeded extends Error {
  readonly code = "budget_limit";
}

/**
 * Whether an error is, or was caused by, a budget refusal (ApiBudgetExceeded,
 * or an error a caller rewrapped with code "budget_limit"). A queue that sees
 * one waits and tries later without spending an attempt: the work is paused,
 * not failing.
 */
export function isBudgetPause(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 5; depth += 1) {
    if (current instanceof ApiBudgetExceeded || (current as { code?: unknown }).code === "budget_limit") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** How long a queue waits before it tries budget-paused work again. */
export const BUDGET_PAUSE_RETRY_MS = 15 * 60_000;
export class InvalidBudgetAction extends Error {}

function parse(config?: Record<string, unknown>) {
  const parsed = budgetRulesSchema.safeParse(config?.rules);
  const resumes = config?.resumes && typeof config.resumes === "object" ? config.resumes as Record<string, unknown> : {};
  return { rules: parsed.success ? parsed.data : [], resumes };
}

/** Spent in the rule's current period: reported USD, or for a credit rule the provider's credits. */
async function usage(rule: BudgetRule, now: Date) {
  const credits = budgetUnit(rule) === "credits";
  const [{ spent }] = await db.select({
    spent: credits ? sql<string | null>`sum(${events.credits})::text`
      : sql<string | null>`sum(coalesce(${events.actualCost}, ${events.estimatedCost}))::text`,
  }).from(events).where(and(
    inOrg(events), credits ? undefined : eq(events.currency, "USD"), gte(events.occurredAt, budgetWindow(rule.period, now)),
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

/**
 * Refuses a budgeted call (ApiBudgetExceeded) once a rule that covers it
 * has reached its limit this period, or, for a model call, once the
 * platform-wide PLATFORM_MONTHLY_AI_CAP_USD is reached.
 */
export async function enforceBudget(call: BudgetedCall) {
  const [row] = await db.select({ config: gridProviders.config }).from(gridProviders).where(scope());
  const { rules, resumes } = parse(row?.config);
  const now = new Date();
  for (const rule of rules) {
    if (!ruleRefuses(rule, call, resumes[budgetKey(rule)] === budgetWindow(rule.period, now).toISOString())) continue;
    if (await usage(rule, now) >= rule.limit) {
      throw new ApiBudgetExceeded(call.kind === "inference"
        ? "AI execution is paused by an API usage budget."
        : `${call.provider} calls are paused by an API usage budget.`);
    }
  }
  if (call.kind === "inference") await enforcePlatformCap(now);
}

export function enforceInferenceBudget(provider: string, agent?: string | null) {
  return enforceBudget({ provider, agent, kind: "inference" });
}

let platformSpend: { at: number; month: number; usd: number } | null = null;

/**
 * Model spend this month across every organization (the operator's safety
 * net, not a tenant's view: a deliberate platform-wide aggregate, like the
 * monitoring checks). Cached a minute per process.
 */
export async function platformMonthSpend(now = new Date()) {
  const month = +budgetWindow("monthly", now);
  if (platformSpend && platformSpend.month === month && now.getTime() - platformSpend.at < 60_000) return platformSpend.usd;
  const [{ spent }] = await db.select({
    spent: sql<string | null>`sum(coalesce(${events.actualCost}, ${events.estimatedCost}))::text`,
  }).from(events).where(and(eq(events.currency, "USD"), eq(events.provider, "openrouter"), gte(events.occurredAt, new Date(month))));
  platformSpend = { at: now.getTime(), month, usd: Number(spent ?? 0) };
  return platformSpend.usd;
}

async function enforcePlatformCap(now: Date) {
  const cap = platformCapUsd(process.env.PLATFORM_MONTHLY_AI_CAP_USD);
  if (cap !== null && await platformMonthSpend(now) >= cap) {
    throw new ApiBudgetExceeded("AI execution is paused: the platform's monthly AI spending cap is reached.");
  }
}

import { z } from "zod";

export const budgetRuleSchema = z.strictObject({
  period: z.enum(["daily", "monthly"]),
  scope: z.enum(["all", "agent", "provider"]),
  target: z.string().trim().max(100),
  limit: z.number().min(0.01).max(1_000_000),
  action: z.enum(["notify", "pause_scope", "pause_ai", "approval"]),
  /**
   * What the limit counts: reported USD (the default; missing on rules saved
   * before credits existed) or a provider's own credits, for providers that
   * bill in credits and report no price (SignalHire, EmailVerify).
   */
  unit: z.enum(["usd", "credits"]).optional(),
}).superRefine((rule, ctx) => {
  if (rule.scope !== "all" && !rule.target) ctx.addIssue({ code: "custom", message: "Enter a provider or agent key." });
  if (rule.unit === "credits" && rule.scope !== "provider") {
    ctx.addIssue({ code: "custom", message: "A credit limit counts one provider's credits: choose the Provider scope." });
  }
});

export type BudgetRule = z.infer<typeof budgetRuleSchema>;
/** A USD rule keeps the key it had before credits existed, so a resume already approved still holds. */
export const budgetKey = (rule: BudgetRule) => JSON.stringify([rule.period, rule.scope, rule.scope === "all" ? "" : rule.target,
  ...(rule.unit === "credits" ? ["credits"] : [])]);
export const budgetUnit = (rule: Pick<BudgetRule, "unit">) => rule.unit ?? "usd";
/** "$1.50" or "120 credits". */
export function formatBudgetAmount(amount: number, unit: "usd" | "credits", digits = 2) {
  return unit === "credits" ? `${Number(amount.toFixed(2))} credits` : `$${amount.toFixed(digits)}`;
}
export const budgetRulesSchema = z.array(budgetRuleSchema).max(30).refine(
  (rules) => new Set(rules.map(budgetKey)).size === rules.length,
  { message: "Enter only one budget per period, scope and unit." },
);
export type BudgetStatus = BudgetRule & { key: string; spent: number; resumed: boolean };

export function budgetWindow(period: BudgetRule["period"], now: Date) {
  const start = new Date(now);
  start.setUTCHours(0, 0, 0, 0);
  if (period === "monthly") start.setUTCDate(1);
  return start;
}

/**
 * What a budget-checked call is: a model call ("inference"), or another
 * provider that bills per call ("paid": Apify actors, SignalHire, EmailVerify).
 */
export type BudgetedCall = { provider: string; agent?: string | null; kind: "inference" | "paid" };

/**
 * Whether a rule, once its limit is reached, refuses this call. "notify"
 * never refuses; "pause_ai" refuses every model call and no other kind;
 * "pause_scope" and "approval" refuse what they cover, approval until a
 * person resumes it for the current period.
 */
export function ruleRefuses(rule: BudgetRule, call: BudgetedCall, resumed: boolean) {
  if (rule.action === "notify" || (rule.action === "approval" && resumed)) return false;
  if (rule.action === "pause_ai") return call.kind === "inference";
  return rule.scope === "all" || (rule.scope === "provider" && rule.target === call.provider)
    || (rule.scope === "agent" && rule.target === call.agent);
}

/** PLATFORM_MONTHLY_AI_CAP_USD: model spend across every organization this calendar month (UTC); unset or invalid means none. */
export function platformCapUsd(raw: string | undefined) {
  const value = Number(raw?.trim() || NaN);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** 80% of a limit is a warning, the limit itself is reached. */
export function spendLevel(spent: number, limit: number): "ok" | "warning" | "reached" {
  if (!(limit > 0)) return "ok";
  if (spent >= limit) return "reached";
  return spent >= limit * 0.8 ? "warning" : "ok";
}

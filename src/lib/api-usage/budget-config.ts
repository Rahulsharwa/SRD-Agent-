import { z } from "zod";

export const budgetRuleSchema = z.strictObject({
  period: z.enum(["daily", "monthly"]),
  scope: z.enum(["all", "agent", "provider"]),
  target: z.string().trim().max(100),
  limit: z.number().min(0.01).max(1_000_000),
  action: z.enum(["notify", "pause_scope", "pause_ai", "approval"]),
}).superRefine((rule, ctx) => {
  if (rule.scope !== "all" && !rule.target) ctx.addIssue({ code: "custom", message: "Enter a provider or agent key." });
});

export type BudgetRule = z.infer<typeof budgetRuleSchema>;
export const budgetKey = (rule: BudgetRule) => JSON.stringify([rule.period, rule.scope, rule.scope === "all" ? "" : rule.target]);
export const budgetRulesSchema = z.array(budgetRuleSchema).max(30).refine(
  (rules) => new Set(rules.map(budgetKey)).size === rules.length,
  { message: "Enter only one budget per period and scope." },
);
export type BudgetStatus = BudgetRule & { key: string; spent: number; resumed: boolean };

export function budgetWindow(period: BudgetRule["period"], now: Date) {
  const start = new Date(now);
  start.setUTCHours(0, 0, 0, 0);
  if (period === "monthly") start.setUTCDate(1);
  return start;
}

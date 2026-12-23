import { describe, expect, test } from "bun:test";
import { EvalBudget, EvalBudgetReached, limitFromEnv } from "./budget";

describe("evaluation budget", () => {
  test("stops at the call limit", () => {
    const budget = new EvalBudget(2, 10);
    budget.beforeCall();
    budget.beforeCall();
    expect(() => budget.beforeCall()).toThrow(EvalBudgetReached);
    expect(budget.calls).toBe(2);
  });

  test("stops once reported cost reaches the USD limit", () => {
    const budget = new EvalBudget(100, 0.01);
    budget.beforeCall();
    budget.record(0.006);
    budget.beforeCall();
    budget.record(0.005);
    expect(() => budget.beforeCall()).toThrow(/EVAL_MAX_USD/);
  });

  test("counts calls with no reported price apart", () => {
    const budget = new EvalBudget(5, 1);
    budget.record(undefined);
    budget.record(Number.NaN);
    expect(budget.unpriced).toBe(2);
    expect(budget.usd).toBe(0);
  });

  test("refuses a run without limits and reads limits from env", () => {
    expect(() => new EvalBudget(0, 1)).toThrow();
    expect(() => new EvalBudget(10, 0)).toThrow();
    expect(limitFromEnv("0.25", 1)).toBe(0.25);
    expect(limitFromEnv(undefined, 1)).toBe(1);
    expect(limitFromEnv("-3", 1)).toBe(1);
  });
});

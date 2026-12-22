import { describe, expect, test } from "bun:test";
import { platformCapUsd, ruleRefuses, spendLevel, type BudgetRule } from "./budget-config";

const rule = (over: Partial<BudgetRule>): BudgetRule => ({ period: "monthly", scope: "all", target: "", limit: 10, action: "pause_scope", ...over });
const ai = { provider: "openrouter", agent: "research", kind: "inference" as const };
const signalhire = { provider: "signalhire", agent: "research", kind: "paid" as const };

describe("ruleRefuses", () => {
  test("notify never refuses", () => {
    expect(ruleRefuses(rule({ action: "notify" }), ai, false)).toBe(false);
    expect(ruleRefuses(rule({ action: "notify" }), signalhire, false)).toBe(false);
  });

  test("pause_ai refuses every model call and no paid call", () => {
    const pauseAi = rule({ action: "pause_ai", scope: "provider", target: "apify" });
    expect(ruleRefuses(pauseAi, ai, false)).toBe(true);
    expect(ruleRefuses(pauseAi, signalhire, false)).toBe(false);
  });

  test("pause_scope refuses what it covers, model or paid", () => {
    expect(ruleRefuses(rule({}), signalhire, false)).toBe(true);
    expect(ruleRefuses(rule({ scope: "provider", target: "signalhire" }), signalhire, false)).toBe(true);
    expect(ruleRefuses(rule({ scope: "provider", target: "signalhire" }), ai, false)).toBe(false);
    expect(ruleRefuses(rule({ scope: "agent", target: "research" }), signalhire, false)).toBe(true);
    expect(ruleRefuses(rule({ scope: "agent", target: "crm" }), ai, false)).toBe(false);
  });

  test("approval refuses until resumed for the period", () => {
    expect(ruleRefuses(rule({ action: "approval" }), ai, false)).toBe(true);
    expect(ruleRefuses(rule({ action: "approval" }), ai, true)).toBe(false);
  });
});

describe("platformCapUsd", () => {
  test("reads a positive number, ignores the rest", () => {
    expect(platformCapUsd("250")).toBe(250);
    expect(platformCapUsd(" 12.5 ")).toBe(12.5);
    for (const raw of [undefined, "", "0", "-5", "abc", "Infinity"]) expect(platformCapUsd(raw)).toBeNull();
  });
});

describe("spendLevel", () => {
  test("warns from 80% and is reached at the limit", () => {
    expect(spendLevel(7.99, 10)).toBe("ok");
    expect(spendLevel(8, 10)).toBe("warning");
    expect(spendLevel(10, 10)).toBe("reached");
    expect(spendLevel(5, 0)).toBe("ok");
  });
});

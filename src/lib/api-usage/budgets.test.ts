import { describe, expect, test } from "bun:test";
import { ApiBudgetExceeded, isBudgetPause } from "./budgets";

describe("isBudgetPause", () => {
  test("finds a budget refusal directly, through a cause, or by its code", () => {
    const refusal = new ApiBudgetExceeded("paused");
    expect(isBudgetPause(refusal)).toBe(true);
    expect(isBudgetPause(new Error("research failed after 3 attempts", { cause: refusal }))).toBe(true);
    expect(isBudgetPause(Object.assign(new Error("rewrapped"), { code: "budget_limit" }))).toBe(true);
  });

  test("anything else is a real failure", () => {
    expect(isBudgetPause(new Error("HTTP 500"))).toBe(false);
    expect(isBudgetPause(null)).toBe(false);
    expect(isBudgetPause("budget_limit")).toBe(false);
  });
});

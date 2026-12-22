import { describe, expect, test } from "bun:test";
import { budgetRulesSchema, budgetWindow } from "./budget-config";
import { perUnit, usageDates } from "./report";
import { openRouterUsage } from "./track";
import { agentModelConfig, DEFAULT_AGENT_MODEL_CONFIG } from "@/lib/agent-models/config";

describe("usage accounting", () => {
  test("preserves reported zero cost and counts provider token fields", () => {
    expect(openRouterUsage({
      id: "gen-example", model: "test/model", usage: {
        input_tokens: 120, output_tokens: 20, total_tokens: 140, cost: 0,
        input_tokens_details: { cached_tokens: 80 }, output_tokens_details: { reasoning_tokens: 10 },
      },
    })).toEqual({
      requestId: "gen-example", model: "test/model", inputTokens: 120, outputTokens: 20, totalTokens: 140,
      cachedTokens: 80, reasoningTokens: 10, actualCost: "0", currency: "USD", providerError: false,
    });
  });

  test("leaves unreported costs unknown and detects provider error bodies", () => {
    expect(openRouterUsage({ error: { message: "Secret test fixture" } })).toMatchObject({
      actualCost: null, totalTokens: null, providerError: true,
    });
    expect(openRouterUsage({ usage: { cost: -1, total_tokens: 4.2 } })).toMatchObject({ actualCost: null, totalTokens: null });
  });

  test("uses UTC windows and an inclusive custom end date", () => {
    const now = new Date("2026-12-02T08:00:00Z");
    expect(budgetWindow("monthly", now).toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(usageDates("yesterday", undefined, undefined, now).from.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(usageDates("custom", "2026-11-24", "2026-12-02", now).before.toISOString()).toBe("2026-12-03T00:00:00.000Z");
  });

  test("rejects duplicate budget rules and duplicate model routes", () => {
    const rule = { period: "daily", scope: "all", target: "", limit: 10, action: "approval" };
    expect(budgetRulesSchema.safeParse([rule]).success).toBe(true);
    expect(budgetRulesSchema.safeParse([rule, { ...rule, target: "irrelevant" }]).success).toBe(false);
    const route = { provider: "openrouter", modelId: "test/model" };
    expect(agentModelConfig.safeParse({ ...DEFAULT_AGENT_MODEL_CONFIG, primary: route, fallback: route }).success).toBe(false);
  });
});

describe("cost per result", () => {
  test("divides reported spend by a count, and never by zero or a missing cost", () => {
    expect(perUnit("1.5", 3)).toBe(0.5);
    expect(perUnit("0", 4)).toBe(0);
    expect(perUnit("2", 0)).toBeNull();
    expect(perUnit(null, 5)).toBeNull();
  });
});

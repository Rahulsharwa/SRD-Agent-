import { describe, expect, test } from "bun:test";
import { coerceEnums, draft07Contract } from "./contract";

const schema = {
  type: "object",
  properties: {
    agent: { enum: [1] },
    research: { type: "object", properties: { approach: { enum: ["Research-Gap Selling", "Demo-Led Selling", null] } } },
    stages: { type: "array", items: { type: "object", properties: { kind: { anyOf: [{ enum: ["initial"] }, { enum: ["follow_up"] }] } } } },
  },
};

describe("coerceEnums", () => {
  test("puts near misses right", () => {
    const value = coerceEnums(schema, { agent: "Agent 01", research: { approach: "research gap selling" }, stages: [{ kind: "Follow-Up" }] });
    expect(value).toEqual({ agent: 1, research: { approach: "Research-Gap Selling" }, stages: [{ kind: "follow_up" }] });
  });
  test("leaves anything else for validation to refuse", () => {
    const contract = draft07Contract<{ agent: number }>(schema);
    expect(() => contract.parse({ agent: "2" })).toThrow(/agent must be one of 1/);
    expect(() => contract.parse({ agent: 1, research: { approach: "Consultative" } })).toThrow(/approach must be one of/);
    expect(contract.parse({ agent: "1" }).agent).toBe(1);
  });
});

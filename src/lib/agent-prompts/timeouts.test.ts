import { describe, expect, test } from "bun:test";
import { agentRequestTimeoutMs } from "./config";
import { V2_AGENT_IDS } from "./v2/agents";

describe("agentRequestTimeoutMs", () => {
  test("research and every V2 agent get two minutes for their long structured output", () => {
    expect(agentRequestTimeoutMs("research")).toBe(120_000);
    for (const agent of V2_AGENT_IDS) expect(agentRequestTimeoutMs(agent)).toBe(120_000);
  });
  test("short agents keep 30 seconds", () => {
    for (const agent of ["outreach", "followUp", "reply", "discovery"] as const) expect(agentRequestTimeoutMs(agent)).toBe(30_000);
  });
});

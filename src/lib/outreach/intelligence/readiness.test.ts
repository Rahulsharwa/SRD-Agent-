import { describe, expect, test } from "bun:test";
import { aiGap, campaignAgents, liveCampaignAgents, type BuilderReadiness } from "./readiness";

const ready: BuilderReadiness = { providerConnected: true, modelChosen: true, missingAgents: [], profileApproved: true };

describe("campaignAgents", () => {
  test("a V2 campaign needs the email plan and the Sequence writer, whatever its approval mode", () => {
    expect(campaignAgents({ v2: true, steps: 5 })).toEqual(["v2Research", "v2Sequence", "v2FirstTouch", "v2FollowUp"]);
  });
  test("an older campaign keeps Outreach, and Follow-up past one step", () => {
    expect(campaignAgents({ v2: false, steps: 1 })).toEqual(["outreach"]);
    expect(campaignAgents({ v2: false, steps: 3 })).toEqual(["outreach", "followUp"]);
  });
});

describe("aiGap", () => {
  test("nothing missing: no gap", () => {
    expect(aiGap(ready)).toBeNull();
  });
  test("a connected provider is not blamed for an unpublished agent", () => {
    const gap = aiGap({ ...ready, missingAgents: [{ id: "v2Sequence", name: "Sequence writer" }] });
    expect(gap?.message).not.toContain("provider");
    expect(gap).toMatchObject({ href: "/agent-workflows?agent=v2Sequence", action: "Publish Sequence writer" });
  });
  test("counts the other missing agents", () => {
    const gap = aiGap({ ...ready, missingAgents: [{ id: "v2Research", name: "Campaign email plan" }, { id: "v2Sequence", name: "Sequence writer" }] });
    expect(gap?.message).toContain("(and 1 more agent)");
  });
  test("checked in fixing order: provider, model, agents, profile", () => {
    expect(aiGap({ providerConnected: false, modelChosen: false, missingAgents: [{ id: "v2Sequence", name: "Sequence writer" }], profileApproved: false })?.href).toBe("/settings/ai");
    expect(aiGap({ ...ready, modelChosen: false, profileApproved: false })?.href).toBe("/settings/agent-models");
    expect(aiGap({ ...ready, profileApproved: false })?.href).toBe("/settings/organization-intelligence");
  });
});

describe("liveCampaignAgents", () => {
  test("a V2 campaign sends with research, the plan and the two writers, never the preview-only Sequence writer", () => {
    expect(liveCampaignAgents({ v2: true, steps: 5 })).toEqual(["research", "v2Research", "v2FirstTouch", "v2FollowUp"]);
    expect(liveCampaignAgents({ v2: true, steps: 1 })).toEqual(["research", "v2Research", "v2FirstTouch"]);
    expect(liveCampaignAgents({ v2: true, steps: 5 })).not.toContain("v2Sequence");
    expect(liveCampaignAgents({ v2: true, steps: 5 })).not.toContain("v2Reply");
  });
  test("a pre-V2 campaign keeps its own writers", () => {
    expect(liveCampaignAgents({ v2: false, steps: 3 })).toEqual(["outreach", "followUp"]);
  });
});

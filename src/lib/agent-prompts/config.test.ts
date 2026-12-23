import { describe, expect, test } from "bun:test";
import { agentIds, agents, legacyAgentIds, promptDraft, requiredPromptSections, starterPrompt, submissionTool } from "./config";
import { expandPrompt, generatedDraft } from "./preview";

describe("agent prompt configuration", () => {
  test("renders all required sections and one registered submission tool for each role", () => {
    const tools = new Set<string>();
    for (const id of legacyAgentIds) {
      const starter = starterPrompt(id);
      expect(promptDraft.safeParse(starter).success).toBe(true);
      expect(starter.systemPrompt).toContain(submissionTool(id));
      expect(starter.systemPrompt.split("\n").filter((part) => part.startsWith("# "))).toEqual(requiredPromptSections.map((heading) => `# ${heading}`));
      tools.add(submissionTool(id));
    }
    expect(tools.size).toBe(5);
    expect(new Set(agentIds.map(submissionTool)).size).toBe(agentIds.length);
    expect(submissionTool("followUp")).toBe("submit_follow_up_preview");
  });

  test("validates heading order in edited system prompts", () => {
    const prompt = starterPrompt("outreach");
    expect(promptDraft.safeParse({ ...prompt, systemPrompt: prompt.systemPrompt.replace("# Context", "# Notes") }).success).toBe(false);
  });

  test("loads model guidance into the approved prompt structure without using workflow expressions", () => {
    const proposal = generatedDraft("research", {
      systemGuidance: "# Untrusted heading\nPrefer source citations.", userPrompt: "Use explicit evidence.",
      summary: "Ask for stronger evidence", missingInformation: ["Industry"],
    });
    const { missingInformation, ...draft } = proposal;
    expect(missingInformation).toEqual(["Industry"]);
    expect(promptDraft.safeParse(draft).success).toBe(true);
    expect(draft.systemPrompt).toContain("Prefer source citations.");
    expect(draft.systemPrompt).not.toContain("# Untrusted heading");
    expect(expandPrompt("{{organization_name}} {{current_datetime}} {{unregistered}}", "Example", new Date("2026-12-02T03:30:00Z")))
      .toBe("Example 2026-12-02T03:30:00.000Z {{unregistered}}");
  });

  test("requires an opt-out preview to suppress without drafting a reply", () => {
    expect(agents.reply.schema.safeParse(agents.reply.exampleOutput).success).toBe(true);
    expect(agents.reply.schema.safeParse({ ...agents.reply.exampleOutput, draft: "Can we change your mind?" }).success).toBe(false);
  });
});

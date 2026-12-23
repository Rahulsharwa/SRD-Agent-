import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { renderV2PromptModule } from "../../../../scripts/build-v2-prompt-module";
import { frameworkFor, modelRoleFor, promptDraft, starterPrompt } from "../config";
import { V2_AGENT_IDS, v2PackagePrompt } from "./agents";
import { V2_PACKAGE_MANIFEST } from "./package.generated";

describe("the V2.0 prompt package", () => {
  test("the embedded module is current and every file matches its checksum", () => {
    expect(readFileSync("src/lib/agent-prompts/v2/package.generated.ts", "utf8")).toBe(renderV2PromptModule());
    for (const [file, sha] of Object.entries(V2_PACKAGE_MANIFEST)) {
      expect(createHash("sha256").update(readFileSync(`src/lib/agent-prompts/v2/${file}`)).digest("hex")).toBe(sha);
    }
  });

  test("V2 agents are their own slots on their legacy counterparts' models", () => {
    expect(V2_AGENT_IDS.map(modelRoleFor)).toEqual(["research", "outreach", "outreach", "followUp", "reply"]);
    for (const agent of V2_AGENT_IDS) {
      expect(frameworkFor(agent)).toBe("v2-10");
      expect(promptDraft.safeParse(starterPrompt(agent)).success).toBe(true);
    }
    expect(frameworkFor("outreach")).toBe("legacy6");
  });

  test("the package text reaches ProTechSavvy verbatim and every other tenant neutral", () => {
    for (const agent of V2_AGENT_IDS) {
      const own = v2PackagePrompt(agent, "ProTechSavvy");
      expect(own.systemPrompt).toContain("ProTechSavvy");
      const other = v2PackagePrompt(agent, "Northwind Traders");
      expect(other.systemPrompt).not.toMatch(/ProTechSavvy|AgentSDR/);
      expect(other.userPrompt).not.toMatch(/ProTechSavvy|AgentSDR/);
      expect(other.systemPrompt).toContain("{{organization.name}}");
      expect(promptDraft.safeParse({ ...other, summary: "neutral" }).success).toBe(true);
    }
  });
});

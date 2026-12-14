import { describe, expect, test } from "bun:test";
import { changedProtectedSections, joinPromptSections, splitPromptSections } from "./sections";
import { v2PackagePrompt } from "./v2/agents";
import { starterPrompt } from "./config";

describe("prompt sections", () => {
  const v2 = v2PackagePrompt("v2FirstTouch", "Northwind").systemPrompt;

  test("a V2 prompt splits into its ten sections and joins back byte for byte", () => {
    const sections = splitPromptSections(v2);
    expect(sections.filter((section) => section.heading).map((section) => section.name)).toHaveLength(10);
    expect(sections.filter((section) => section.protected).map((section) => section.name)).toEqual(["Available Tools", "Output Format"]);
    expect(joinPromptSections(sections)).toBe(v2);
  });

  test("a legacy prompt keeps its own protected sections", () => {
    const legacy = starterPrompt("outreach").systemPrompt;
    expect(joinPromptSections(splitPromptSections(legacy))).toBe(legacy);
    expect(splitPromptSections(legacy).filter((section) => section.protected).map((section) => section.name))
      .toEqual(["Available Tools & When to Use Them", "Output Format", "Examples"]);
  });

  test("an edit to an editable section is allowed; to a protected one, reported", () => {
    const sections = splitPromptSections(v2);
    const editable = sections.find((section) => section.name === "Campaign-Specific Behaviour")!;
    editable.body = `${editable.body}\nExtra guidance.\n`;
    expect(changedProtectedSections(joinPromptSections(sections), v2)).toEqual([]);
    const output = sections.find((section) => section.name === "Output Format")!;
    output.body = output.body.replace(/"/, "'");
    expect(changedProtectedSections(joinPromptSections(sections), v2)).toEqual(["Output Format"]);
    expect(changedProtectedSections(v2.replace(/# 3\. Available Tools[\s\S]*?(?=# 4\.)/, ""), v2)).toEqual(["Available Tools"]);
  });
});

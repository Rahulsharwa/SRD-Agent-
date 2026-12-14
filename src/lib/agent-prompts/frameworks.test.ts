import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { estimateTokens, routeBudget, UNKNOWN_CONTEXT_TOKENS } from "./budget";
import { detectPromptFramework, promptDraft, promptFrameworkIssues, sectionHeading, starterPrompt, stripProtectedSections, v2PromptSections } from "./config";
import { draft07Contract, OutputContractError } from "./contract";
import { buildAgentRequest } from "./request";
import { expandPromptVariables, inspectPromptTokens, promptTokenErrors, promptTokenWarnings } from "./variables";

const v2System = (filler = "") => v2PromptSections.map((name, index) =>
  `${sectionHeading("v2-10", index)}\n${name === "Available Tools" ? "Tool list for the sandbox." : name === "Output Format" ? "{ \"schema\": true }" : `Guidance for ${name} at {{organization.name}}.${filler}`}\n`).join("\n");
const v2User = "# Task\nResearch.\n\n# Current Date/Time\n{{ $now.toISO() }}\n\n# Campaign and workflow data\n{{ JSON.stringify($json) }}";

describe("prompt frameworks", () => {
  test("detects the V2.0 numbered layout and keeps legacy prompts on six sections", () => {
    expect(detectPromptFramework(v2System())).toBe("v2-10");
    expect(detectPromptFramework(starterPrompt("research").systemPrompt)).toBe("legacy6");
    expect(promptFrameworkIssues(v2System())).toEqual([]);
  });

  test("applies each framework's own length limit", () => {
    const long = v2System("x".repeat(3_000));
    expect(long.length).toBeGreaterThan(12_000);
    expect(promptDraft.safeParse({ systemPrompt: long, userPrompt: v2User, summary: "V2" }).success).toBe(true);
    const legacy = starterPrompt("outreach");
    const tooLong = { ...legacy, systemPrompt: legacy.systemPrompt.replace("# Rules & Guardrails", `# Rules & Guardrails\n${"y".repeat(12_100)}`) };
    expect(promptDraft.safeParse(tooLong).success).toBe(false);
    expect(promptDraft.safeParse({ systemPrompt: v2System("z".repeat(5_500)), userPrompt: v2User, summary: "V2" }).success).toBe(false);
  });

  test("requires all ten V2 sections in order", () => {
    const swapped = v2System().replace("# 4. Business Knowledge", "# 4. Knowledge");
    expect(promptFrameworkIssues(swapped)[0]).toContain("ten numbered");
  });

  test("strips protected sections for each framework", () => {
    const stripped = stripProtectedSections(v2System());
    expect(stripped).not.toContain("# 3. Available Tools");
    expect(stripped).not.toContain("# 10. Output Format");
    expect(stripped).toContain("# 9. Guardrails & Escalation");
    const legacy = stripProtectedSections(starterPrompt("research").systemPrompt);
    expect(legacy).not.toContain("# Examples");
    expect(legacy).toContain("# Rules & Guardrails");
  });
});

describe("prompt variables", () => {
  test("classifies variables, aliases, expressions, merge tokens and unknown names", () => {
    const kinds = inspectPromptTokens("{{organization.name}} {{organization_name}} {{ $now.toISO() }} {{SIGNATURE}} {{nope}} {{ $env.KEY }}").map((token) => token.kind);
    expect(kinds).toEqual(["variable", "alias", "expression", "merge", "unknown", "forbidden"]);
    expect(promptTokenWarnings("{{firstName}} {{nope}}")).toHaveLength(2);
  });

  test("allows the two n8n expressions only in a V2 user prompt", () => {
    expect(promptTokenErrors(v2User, { field: "user", v2: true })).toEqual([]);
    expect(promptTokenErrors(v2User, { field: "user", v2: false })).toHaveLength(2);
    expect(promptTokenErrors(v2User, { field: "system", v2: true })).toHaveLength(2);
    expect(promptTokenErrors("{{ $json.secret }} {{ process.env.X() }}", { field: "user", v2: true })).toHaveLength(2);
    expect(promptDraft.safeParse({ systemPrompt: v2System(), userPrompt: "{{ $items() }}", summary: "bad" }).success).toBe(false);
  });

  test("fills canonical names and aliases, leaves the rest as written, honours escapes", () => {
    expect(expandPromptVariables("{{organization.name}}/{{organization_name}}/{{campaign.name}}/\\{{organization.name}}/{{booking_link}}", { "organization.name": "Acme" }))
      .toBe("Acme/Acme/{{campaign.name}}/\\{{organization.name}}/{{booking_link}}");
  });
});

describe("one request builder for preview and live", () => {
  const now = new Date("2026-12-15T10:00:00.000Z");
  const record = (mode: "live" | "preview") => ({ context: { mode, now: now.toISOString() }, person: { first_name: "Asha" } });

  test("a V2 request differs between preview and live only by the record's mode", () => {
    const live = buildAgentRequest({ prompt: { systemPrompt: v2System(), userPrompt: v2User }, organizationName: "Acme", now, input: record("live") });
    const preview = buildAgentRequest({ prompt: { systemPrompt: v2System(), userPrompt: v2User }, organizationName: "Acme", now, input: record("preview") });
    expect(live.framework).toBe("v2-10");
    expect(live.editableInstructions).toBe(preview.editableInstructions);
    expect(live.userPrompt.replace('"mode":"live"', '"mode":"preview"')).toBe(preview.userPrompt);
    expect(live.userPrompt).toContain(now.toISOString());
    expect(live.userPrompt).toContain(JSON.stringify(record("live")));
    expect(live.editableInstructions).toContain("Guidance for Context at Acme.");
  });

  test("a legacy request is byte-identical to the format runs used before frameworks", () => {
    const prompt = starterPrompt("research");
    const built = buildAgentRequest({ prompt, organizationName: "Acme", now, input: { leadId: "l1" }, approvedOrganization: "{}" });
    expect(built.userPrompt).toBe(JSON.stringify({ task: prompt.userPrompt, approvedOrganization: "{}", input: { leadId: "l1" } }));
    expect(built.editableInstructions).toContain(`Current Date/Time: ${now.toISOString()}`);
  });
});

describe("token budgets", () => {
  test("estimates conservatively and refuses a route that would overflow", () => {
    expect(estimateTokens("a".repeat(35))).toBe(10);
    expect(routeBudget({ contextLength: 128_000, maxOutputTokens: 4_000, promptTokens: 20_000 }).fits).toBe(true);
    expect(routeBudget({ contextLength: 16_000, maxOutputTokens: 4_000, promptTokens: 12_000 }).fits).toBe(false);
    const unknown = routeBudget({ contextLength: null, maxOutputTokens: 512, promptTokens: 100 });
    expect(unknown.contextKnown).toBe(false);
    expect(unknown.contextTokens).toBe(UNKNOWN_CONTEXT_TOKENS);
  });
});

describe("Draft-07 output contracts", () => {
  const schema = {
    $schema: "http://json-schema.org/draft-07/schema#", title: "Example", type: "object",
    properties: { action: { enum: ["go", "stop"] }, draft: { anyOf: [{ type: "object", properties: { text: { type: "string", minLength: 1 } }, required: ["text"], additionalProperties: false }, { type: "null" }] } },
    required: ["action", "draft"], additionalProperties: false,
  };

  test("sends the schema without document keys and validates with ajv", () => {
    const contract = draft07Contract<{ action: string; draft: { text: string } | null }>(schema);
    expect(contract.jsonSchema).not.toHaveProperty("$schema");
    expect(contract.parse({ action: "go", draft: { text: "Hi" } }).action).toBe("go");
    expect(contract.parse({ action: "stop", draft: null }).draft).toBeNull();
    expect(() => contract.parse({ action: "go", draft: { text: "" } })).toThrow(OutputContractError);
    expect(() => contract.parse({ action: "go", draft: null, extra: 1 })).toThrow(OutputContractError);
  });

  test("runs semantic checks after the schema passes", () => {
    const contract = draft07Contract<{ action: string; draft: unknown }>(schema, (value) => {
      if (value.action === "go" && value.draft === null) throw new Error("go needs a draft");
    });
    expect(() => contract.parse({ action: "go", draft: null })).toThrow("go needs a draft");
  });
});

test("the V2.0 package prompts, if present, validate as V2 drafts", () => {
  for (const agent of ["01", "02", "03", "04"]) {
    let systemPrompt: string;
    let userPrompt: string;
    try {
      systemPrompt = readFileSync(`src/lib/agent-prompts/v2/agent-${agent}/system-prompt.txt`, "utf8");
      userPrompt = readFileSync(`src/lib/agent-prompts/v2/agent-${agent}/user-prompt.txt`, "utf8");
    } catch { return; }
    const parsed = promptDraft.safeParse({ systemPrompt, userPrompt, summary: "V2.0 package" });
    expect(parsed.error?.issues ?? []).toEqual([]);
  }
});

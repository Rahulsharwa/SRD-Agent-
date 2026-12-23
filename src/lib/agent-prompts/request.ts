/**
 * The one place an agent's messages are built, for the sandbox preview and
 * live runs alike (pure, client-safe). Same prompt, same record, same time →
 * the same request; only the record's own `context.mode` tells them apart.
 */
import { detectPromptFramework, stripProtectedSections, type PromptFramework } from "./config";
import { expandPromptVariables, type PromptValues } from "./variables";

export function expandPrompt(prompt: string, organization: string, now = new Date(), values: PromptValues = {}) {
  return expandPromptVariables(prompt, { ...values, "organization.name": organization, current_datetime: now.toISOString() });
}

export type AgentRequestInput = {
  prompt: { systemPrompt: string; userPrompt: string };
  organizationName: string;
  now: Date;
  /** The task input. For a V2 prompt, the curated record that `$json` stands for. */
  input: unknown;
  /** Legacy prompts carry the approved organization profile beside the input. */
  approvedOrganization?: string;
  values?: PromptValues;
};

export type AgentRequest = {
  framework: PromptFramework;
  /** Goes into `agents/execution-rules` as `editable_instructions`. */
  editableInstructions: string;
  userPrompt: string;
};

export function buildAgentRequest({ prompt, organizationName, now, input, approvedOrganization, values }: AgentRequestInput): AgentRequest {
  const framework = detectPromptFramework(prompt.systemPrompt);
  const editableInstructions = expandPrompt(stripProtectedSections(prompt.systemPrompt, framework), organizationName, now, values);
  if (framework === "v2-10") {
    // A V2 record carries the organization itself (company_knowledge). Any other task run on a V2 prompt
    // (the brief, step and objective suggestions use the Sequence writer's) gets the approved profile beside its input.
    const record = typeof input === "object" && input !== null && "identity" in input;
    const json = record || approvedOrganization === undefined ? input : { input, approvedOrganization };
    const userPrompt = expandPromptVariables(prompt.userPrompt, {
      ...values, "organization.name": organizationName, current_datetime: now.toISOString(),
    }, { now: now.toISOString(), json: JSON.stringify(json) });
    return { framework, editableInstructions, userPrompt };
  }
  // Byte-for-byte what live runs sent before frameworks existed.
  return {
    framework, editableInstructions,
    userPrompt: JSON.stringify({ task: expandPrompt(prompt.userPrompt, organizationName, now, values), approvedOrganization, input }),
  };
}

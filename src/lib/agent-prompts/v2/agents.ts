/**
 * The four V2.0 agents. They are their own prompt slots (`v2Research` …),
 * never the legacy ones, so publishing a V2 prompt cannot change how a
 * legacy campaign is written. Each runs on the model routes of its legacy
 * counterpart (Settings → AI models).
 */
import research from "./agent-01/output-schema.json";
import firstTouch from "./agent-02/output-schema.json";
import followUp from "./agent-03/output-schema.json";
import reply from "./agent-04/output-schema.json";
import researchExample from "./agent-01/example-output.json";
import firstTouchExample from "./agent-02/example-output.json";
import followUpExample from "./agent-03/example-output.json";
import replyExample from "./agent-04/example-output.json";
import researchInput from "./agent-01/example-input.json";
import firstTouchInput from "./agent-02/example-input.json";
import followUpInput from "./agent-03/example-input.json";
import replyInput from "./agent-04/example-input.json";
import { V2_PROMPTS } from "./package.generated";
import { sequenceOutputSchema } from "./agent-05/schema";
import { SEQUENCE_SYSTEM_PROMPT, SEQUENCE_USER_PROMPT } from "./agent-05/prompt";

/** Agent 05 declining a genuine blocker (never sparse research): the shape of a non-draft result. */
const sequenceHoldExample = {
  schema_version: "2.0", agent: 5, identity: firstTouchExample.identity, campaign: firstTouchExample.campaign,
  action: "human_review", reason_code: "identity_conflict", review_required: true, emails: [],
  next_action: { action: "human_review", sequence_complete: false, due_at: null, reason: "The research describes a different company from the contact record; a person must confirm who this is." },
};

export const V2_AGENT_IDS = ["v2Research", "v2Sequence", "v2FirstTouch", "v2FollowUp", "v2Reply"] as const;
export type V2AgentId = (typeof V2_AGENT_IDS)[number];

export const v2Agents = {
  v2Research: {
    packageAgent: "01", number: 1, modelRole: "research", label: "V2 Research",
    objective: "Research one recipient for the selected campaign and plan the first touch plus four follow-ups.",
    schema: research, exampleInput: researchInput, exampleOutput: researchExample,
  },
  v2Sequence: {
    packageAgent: "05", number: 5, modelRole: "outreach", label: "V2 Sequence writer",
    objective: "Write one recipient's first touch and four follow-ups in one pass, each with its own angle and technique audit, for a person to approve together.",
    schema: sequenceOutputSchema, exampleInput: firstTouchInput, exampleOutput: sequenceHoldExample,
  },
  v2FirstTouch: {
    packageAgent: "02", number: 2, modelRole: "outreach", label: "V2 First touch",
    objective: "Write the personalised first-touch email and its sales technique audit.",
    schema: firstTouch, exampleInput: firstTouchInput, exampleOutput: firstTouchExample,
  },
  v2FollowUp: {
    packageAgent: "03", number: 3, modelRole: "followUp", label: "V2 Follow-up",
    objective: "Write the one due follow-up (1–4) with new value, in the original thread.",
    schema: followUp, exampleInput: followUpInput, exampleOutput: followUpExample,
  },
  v2Reply: {
    packageAgent: "04", number: 4, modelRole: "reply", label: "V2 Reply & booking",
    objective: "Answer the latest prospect message, qualify, and coordinate verified meetings.",
    schema: reply, exampleInput: replyInput, exampleOutput: replyExample,
  },
} as const;

export const isV2Agent = (agent: string): agent is V2AgentId => (V2_AGENT_IDS as readonly string[]).includes(agent);

/** The organization the package's text was written for; it receives it verbatim. */
export const PACKAGE_TENANT = /protech\s*savvy/i;

/**
 * The package text, made tenant-neutral for every other organization: the
 * product name becomes the organization's variable and the ProTechSavvy
 * example is removed. This is the only change ever made to the package text.
 */
export function v2PackagePrompt(agent: V2AgentId, organizationName: string) {
  const prompt = agent === "v2Sequence" ? { systemPrompt: SEQUENCE_SYSTEM_PROMPT, userPrompt: SEQUENCE_USER_PROMPT }
    : V2_PROMPTS[v2Agents[agent].packageAgent as keyof typeof V2_PROMPTS];
  if (PACKAGE_TENANT.test(organizationName)) return { systemPrompt: prompt.systemPrompt, userPrompt: prompt.userPrompt };
  const neutral = (text: string) => text
    .replace(/Example context for a ProTechSavvy workspace is [^.]*\([^)]*\)[^.]*\. This example is not a global offer catalogue\. Do not mention ProTechSavvy in another tenant\. /, "")
    .replace(/AgentSDR is multi-tenant\./g, "The platform is multi-tenant.")
    .replace(/actual AgentSDR\/n8n tools/g, "actual platform tools")
    .replace(/\bAgentSDR\b/g, "{{organization.name}}");
  return { systemPrompt: neutral(prompt.systemPrompt), userPrompt: neutral(prompt.userPrompt) };
}

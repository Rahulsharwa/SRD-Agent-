import { z } from "zod";

export const AGENT_MODEL_ROLES = {
  research: "Lead Research",
  outreach: "Initial Outreach",
  followUp: "Follow-up",
  reply: "Reply Management",
  discovery: "Discovery Strategist",
  configurator: "AI Agent Configurator",
} as const;

export const agentModelRole = z.enum(["research", "outreach", "followUp", "reply", "discovery", "configurator"]);
export type AgentModelRole = z.infer<typeof agentModelRole>;
const route = z.strictObject({ provider: z.string().min(1).max(120), modelId: z.string().min(1).max(200) });

export const agentModelConfig = z.strictObject({
  primary: route.nullable(),
  alternative: route.nullable(),
  fallback: route.nullable(),
  temperature: z.number().min(0).max(2).nullable(),
  maxOutputTokens: z.number().int().min(16).max(16_384),
  reasoning: z.enum(["default", "low", "medium", "high"]),
}).superRefine(({ primary, alternative, fallback }, ctx) => {
  const configured = [primary, alternative, fallback].filter((value) => value !== null);
  if (new Set(configured.map((value) => JSON.stringify(value))).size !== configured.length) {
    ctx.addIssue({ code: "custom", message: "Choose distinct primary, alternative, and fallback models." });
  }
});

export type AgentModelConfig = z.infer<typeof agentModelConfig>;
export const DEFAULT_AGENT_MODEL_CONFIG: AgentModelConfig = {
  primary: null, alternative: null, fallback: null, temperature: null, maxOutputTokens: 512, reasoning: "default",
};

import type { AgentId } from "@/lib/agent-prompts/config";

/**
 * The agents whose published prompts write a campaign's emails. A V2
 * campaign (every new one) needs the Campaign email plan, the Sequence
 * writer (its preview samples), the First-touch writer (the first email that
 * is sent) and the Follow-up writer (each follow-up, when due). A campaign
 * created before V2 keeps Initial Outreach and, past one step, Follow-up.
 */
export function campaignAgents(campaign: { v2: boolean; steps: number }): AgentId[] {
  return campaign.v2 ? ["v2Research", "v2Sequence", "v2FirstTouch", "v2FollowUp"] : ["outreach", ...(campaign.steps > 1 ? ["followUp" as const] : [])];
}

/**
 * The agents whose published prompts a campaign needs to SEND, each by its
 * role (the launch gate, review.ts). A V2 campaign: the Lead research report
 * (each person's research, once), the Campaign email plan, the First-touch
 * writer (the first email) and, past one step, the Follow-up writer. The
 * Sequence writer only writes Preview samples, never a sent email, so it is
 * the builder's concern (campaignAgents), not the launch's. Replies are
 * detected and stop the sequence at ingest, with no agent involved.
 */
export function liveCampaignAgents(campaign: { v2: boolean; steps: number }): AgentId[] {
  if (!campaign.v2) return campaignAgents(campaign);
  return ["research", "v2Research", "v2FirstTouch", ...(campaign.steps > 1 ? ["v2FollowUp" as const] : [])];
}

/** What the builder knows about the AI a campaign needs, checked on the server. */
export type BuilderReadiness = {
  /** OpenRouter (BYOK) is connected. */
  providerConnected: boolean;
  /** The writer's model role (Settings → AI models) or the organization default has a model. */
  modelChosen: boolean;
  /** Agents this campaign uses that have no published prompt, by the name Agent Workflows shows. */
  missingAgents: { id: AgentId; name: string }[];
  profileApproved: boolean;
};

export type AiGap = { message: string; href: string; action: string };

/**
 * The first thing that stops this campaign's AI, named, with where to fix it,
 * or null when nothing does. Checked in the order a person would fix them.
 */
export function aiGap(readiness: BuilderReadiness): AiGap | null {
  if (!readiness.providerConnected) return { message: "AI needs a connected provider.", href: "/settings/ai", action: "Connect" };
  if (!readiness.modelChosen) return { message: "Choose a model for the Sequence writer in AI models.", href: "/settings/agent-models", action: "Choose a model" };
  const missing = readiness.missingAgents[0];
  if (missing) {
    const others = readiness.missingAgents.length - 1;
    return {
      message: `Publish the ${missing.name} in Agent Workflows: this campaign's emails need it${others ? ` (and ${others} more agent${others === 1 ? "" : "s"})` : ""}.`,
      href: `/agent-workflows?agent=${missing.id}`, action: `Publish ${missing.name}`,
    };
  }
  if (!readiness.profileApproved) return { message: "Approve your company profile: every email draws on it.", href: "/settings/organization-intelligence", action: "Approve profile" };
  return null;
}

/**
 * The one predicate that sends a campaign down the V2 path. It reads the
 * explicit `architecture` written at creation — never inferred from steps,
 * prompts or anything else — so a legacy campaign can never change path.
 */
import type { CampaignContext } from "./context";

export type WithIntelligence = { intelligence?: { context?: unknown } | null } | null | undefined;

export function isV2Campaign(campaign: WithIntelligence): boolean {
  const context = campaign?.intelligence?.context as { architecture?: unknown } | undefined;
  return context?.architecture === "v2";
}

export function v2Context(campaign: WithIntelligence): CampaignContext | null {
  return isV2Campaign(campaign) ? (campaign!.intelligence!.context as CampaignContext) : null;
}

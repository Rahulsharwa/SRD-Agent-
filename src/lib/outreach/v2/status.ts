import type { CampaignIntelligence } from "../intelligence/types";
import { executionEligibility } from "./actions";
import type { V2Output } from "./types";

/**
 * Where a validated V2 draft goes. A preview never queues; an action or a
 * model flag that needs review keeps it on a person's desk in every mode;
 * manual mode waits for approval as any draft does.
 */
export function v2DraftStatus(agent: "v2FirstTouch" | "v2FollowUp", output: Pick<V2Output, "action" | "review_required" | "next_action">,
  mode: "live" | "preview", approval: CampaignIntelligence["mode"]): "preview_only" | "ready" | "needs_review" {
  if (mode === "preview") return "preview_only";
  const decision = executionEligibility(agent, output, { mode, fixture: false, automaticDelivery: approval === "automatic" });
  if (decision.status === "eligible") return "ready";
  if (decision.status === "review" && decision.reason === "manual_approval" && approval === "manual") return "ready";
  return "needs_review";
}

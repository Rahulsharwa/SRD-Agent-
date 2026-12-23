import "server-only";

import { v2Agents, type V2AgentId } from "@/lib/agent-prompts/v2/agents";
import { getPrompt } from "@/lib/observability/langfuse";
import { FIRST_TOUCH_TEMPLATE, FOLLOW_UP_RULES } from "./format";
import type { V2Record } from "./types";

/**
 * The task line beside a V2 agent's own system prompt: the V3 first-touch
 * format and follow-up rules live here, not in the package texts. Live runs
 * and fixture tests both read it, so a version that passes its fixtures was
 * asked for exactly what a live run asks for.
 */
export function v2TaskPrompt(agent: V2AgentId, record: Pick<V2Record, "state">, instruction = "") {
  if (agent === "v2Sequence") return getPrompt("outreach/v2-sequence-task", { rewrite: false });
  return getPrompt("outreach/v2-task", {
    agent: v2Agents[agent].label, firstTouch: agent === "v2FirstTouch", firstTouchFormat: FIRST_TOUCH_TEMPLATE,
    followUp: agent === "v2FollowUp", followUpSequence: record.state?.sequence ?? "", followUpRules: FOLLOW_UP_RULES, instruction,
  });
}

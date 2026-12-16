/**
 * What each V2 agent may decide, and whether a decision may be executed
 * (pure). The model proposes; this table and `executionEligibility` decide.
 *
 * Sources: each agent's §6 Operational Workflow and the package README's
 * "Required server-side checks". A draft action carries a draft; every other
 * action carries none. A preview is never executable.
 */
import type { V2AgentId } from "@/lib/agent-prompts/v2/agents";

export type NextAction =
  | "route_to_agent_2" | "await_approval" | "queue_for_validation" | "wait_for_reply" | "schedule_next_followup_on_acceptance"
  | "complete_on_acceptance" | "pause_and_route_reply" | "hold" | "human_review" | "stop" | "suppress_person" | "block_address"
  | "check_calendar" | "create_calendar_event" | "update_calendar_event" | "cancel_calendar_event" | "defer" | "close" | "no_action";

type ActionRule = {
  /** The next_action values this action may propose. */
  next: readonly NextAction[];
  /** Whether history_draft must be present (true) or null (false). */
  draft: boolean;
  /** A person must review before anything happens, whatever the model said. */
  forcesReview: boolean;
};

const blocked = (next: readonly NextAction[], forcesReview = false): ActionRule => ({ next, draft: false, forcesReview });

export const V2_ACTION_RULES: Record<V2AgentId, Record<string, ActionRule>> = {
  v2Research: {
    research_ready: blocked(["route_to_agent_2", "await_approval", "human_review"]),
    research_needed: blocked(["hold", "human_review", "no_action"]),
    hold: blocked(["hold", "human_review", "no_action"]),
    stop: blocked(["stop", "suppress_person", "block_address", "close", "no_action"]),
    route_reply: blocked(["pause_and_route_reply"]),
    human_review: blocked(["human_review"], true),
  },
  v2Sequence: {
    draft_sequence: { next: ["await_approval", "queue_for_validation"], draft: true, forcesReview: false },
    hold: blocked(["hold", "human_review", "no_action"]),
    stop: blocked(["stop", "suppress_person", "block_address", "close", "no_action"]),
    human_review: blocked(["human_review"], true),
  },
  v2FirstTouch: {
    draft_initial: { next: ["await_approval", "queue_for_validation"], draft: true, forcesReview: false },
    hold: blocked(["hold", "human_review", "no_action"]),
    stop: blocked(["stop", "suppress_person", "block_address", "close", "no_action"]),
    route_reply: blocked(["pause_and_route_reply"]),
    human_review: blocked(["human_review"], true),
  },
  v2FollowUp: {
    draft_followup: { next: ["await_approval", "queue_for_validation"], draft: true, forcesReview: false },
    hold: blocked(["hold", "human_review", "no_action"]),
    stop: blocked(["stop", "suppress_person", "block_address", "close", "no_action"]),
    route_reply: blocked(["pause_and_route_reply"]),
    human_review: blocked(["human_review"], true),
  },
  v2Reply: {
    draft_reply: { next: ["await_approval", "queue_for_validation"], draft: true, forcesReview: false },
    request_availability: blocked(["check_calendar"]),
    request_booking: blocked(["create_calendar_event"]),
    // The gateway has no update operation: a reschedule is always a person's.
    request_reschedule: blocked(["update_calendar_event"], true),
    request_cancellation: blocked(["cancel_calendar_event"]),
    suppress: blocked(["suppress_person"]),
    block_address: blocked(["block_address"]),
    defer: blocked(["defer"]),
    close: blocked(["close"]),
    hold: blocked(["hold", "no_action"]),
    human_review: blocked(["human_review"], true),
  },
};

/** Actions that produce an email draft, per agent. */
export const draftAction = (agent: V2AgentId) =>
  Object.entries(V2_ACTION_RULES[agent]).find(([, rule]) => rule.draft)?.[0] ?? null;

/** Decisions that protect the person and are applied even from a preview-shaped run. */
export const PROTECTIVE_ACTIONS: ReadonlySet<string> = new Set(["suppress", "block_address", "stop"]);

export function actionIssues(agent: V2AgentId, output: { action: string; history_draft: unknown; next_action: { action: string } }) {
  const rule = V2_ACTION_RULES[agent][output.action];
  if (!rule) return [`${output.action} is not an action of ${agent}.`];
  const issues: string[] = [];
  if (rule.draft && output.history_draft === null) issues.push(`${output.action} requires a draft.`);
  if (!rule.draft && output.history_draft !== null) issues.push(`${output.action} must not carry a draft.`);
  if (!rule.next.includes(output.next_action.action as NextAction)) {
    issues.push(`next_action ${output.next_action.action} does not follow ${output.action}.`);
  }
  return issues;
}

export type Eligibility =
  | { status: "eligible" }
  | { status: "review"; reason: string }
  | { status: "blocked"; reason: string };

/**
 * Whether a validated output may be executed now. Only `eligible` may be
 * queued for automatic delivery or acted on without a person; `review` waits
 * for approval; `blocked` never runs.
 */
export function executionEligibility(
  agent: V2AgentId,
  output: { action: string; review_required: boolean; next_action: { action: string } },
  context: { mode: "live" | "preview"; fixture: boolean; automaticDelivery: boolean },
): Eligibility {
  const rule = V2_ACTION_RULES[agent][output.action];
  if (!rule) return { status: "blocked", reason: "unknown_action" };
  if (context.mode !== "live") return { status: "blocked", reason: "preview_only" };
  if (context.fixture) return { status: "blocked", reason: "fixture_data" };
  if (rule.forcesReview || output.review_required) return { status: "review", reason: rule.forcesReview ? "action_requires_review" : "review_required" };
  if (rule.draft) {
    if (!context.automaticDelivery || output.next_action.action !== "queue_for_validation") return { status: "review", reason: "manual_approval" };
    return { status: "eligible" };
  }
  return { status: "eligible" };
}

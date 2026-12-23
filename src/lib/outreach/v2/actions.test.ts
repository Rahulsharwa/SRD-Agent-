import { describe, expect, test } from "bun:test";
import { V2_ACTION_RULES, actionIssues, executionEligibility } from "./actions";

const live = { mode: "live" as const, fixture: false, automaticDelivery: true };
const out = (action: string, next: string, review = false) => ({ action, review_required: review, next_action: { action: next } });

describe("action and eligibility rules", () => {
  test("the action tables cover exactly the schema's actions", () => {
    expect(Object.keys(V2_ACTION_RULES.v2Research)).toEqual(["research_ready", "research_needed", "hold", "stop", "route_reply", "human_review"]);
    expect(Object.keys(V2_ACTION_RULES.v2Reply)).toHaveLength(11);
  });

  test("only a live, reviewed-out, automatic draft queued for validation is eligible", () => {
    expect(executionEligibility("v2FirstTouch", out("draft_initial", "queue_for_validation"), live)).toEqual({ status: "eligible" });
    expect(executionEligibility("v2FirstTouch", out("draft_initial", "await_approval"), live).status).toBe("review");
    expect(executionEligibility("v2FirstTouch", out("draft_initial", "queue_for_validation"), { ...live, automaticDelivery: false }).status).toBe("review");
    expect(executionEligibility("v2FirstTouch", out("draft_initial", "queue_for_validation", true), live).status).toBe("review");
    expect(executionEligibility("v2FirstTouch", out("draft_initial", "queue_for_validation"), { ...live, mode: "preview" })).toEqual({ status: "blocked", reason: "preview_only" });
    expect(executionEligibility("v2FirstTouch", out("draft_initial", "queue_for_validation"), { ...live, fixture: true }).status).toBe("blocked");
  });

  test("a model cannot talk its way out of a forced review", () => {
    expect(executionEligibility("v2Reply", out("request_reschedule", "update_calendar_event", false), live).status).toBe("review");
    expect(executionEligibility("v2Reply", out("human_review", "human_review", false), live).status).toBe("review");
  });

  test("next actions must follow the action", () => {
    expect(actionIssues("v2Reply", { action: "request_booking", history_draft: null, next_action: { action: "check_calendar" } })).toHaveLength(1);
    expect(actionIssues("v2Reply", { action: "request_booking", history_draft: null, next_action: { action: "create_calendar_event" } })).toEqual([]);
    expect(actionIssues("v2Research", { action: "draft_initial", history_draft: null, next_action: { action: "await_approval" } })[0]).toContain("not an action");
  });
});

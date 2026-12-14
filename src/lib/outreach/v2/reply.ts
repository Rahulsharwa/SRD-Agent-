/**
 * Agent 04 in the CRM (pure): the guards that run before any model, what a
 * validated decision becomes, and the checks a fallback draft must pass.
 * The model proposes; these decide. Server half: reply.server.ts.
 */
import { detectsOptOut } from "@/lib/crm/optOut";
import type { ProposalView } from "@/lib/scheduling/v2Verify";
import { executionEligibility, PROTECTIVE_ACTIONS, type Eligibility } from "./actions";
import { calendarVerified, statesUnconfirmedBooking } from "./validate";
import type { V2Output, V2Record } from "./types";

export type ReplyGuardInput = {
  doNotContact: boolean; addressSuppressed: boolean; enrollmentStatus: string | null; latestText: string | null;
};
export type ReplyGuard = "do_not_contact" | "address_blocked" | "enrollment_stopped" | "opt_out";

/** Shared by the agent and the fallback writer: any hit means no model runs and no email is drafted. */
export function v2ReplyGuard(input: ReplyGuardInput): ReplyGuard | null {
  if (input.doNotContact) return "do_not_contact";
  if (input.addressSuppressed) return "address_blocked";
  if (input.enrollmentStatus === "suppressed" || input.enrollmentStatus === "bounced") return "enrollment_stopped";
  if (input.latestText && detectsOptOut(input.latestText)) return "opt_out";
  return null;
}

export type ReplyPlan =
  | { kind: "draft"; review: boolean; reason: string | null }
  | { kind: "suppress" }
  | { kind: "block_address" }
  | { kind: "availability" }
  | { kind: "book"; proposalId: string; start: string; end: string }
  | { kind: "cancel"; proposalId: string }
  | { kind: "defer"; until: Date }
  | { kind: "close" }
  | { kind: "review"; reason: string };

/**
 * What a validated Agent 04 output does. Calendar operations run only where
 * the organization books automatically and the request matches the open
 * proposal exactly; anything else is a person's. A reschedule always is (the
 * gateway has no update operation).
 */
export function planV2Reply(output: V2Output, record: V2Record, options: {
  automaticBooking: boolean; proposal: ProposalView | null; now: Date;
}): { plan: ReplyPlan; eligibility: Eligibility } {
  const eligibility = executionEligibility("v2Reply", output, { mode: record.context.mode, fixture: record.context.fixture, automaticDelivery: true });
  const why = `${output.action}: ${output.reason_code}`;
  // Protecting the person never waits for a preview or a review.
  if (PROTECTIVE_ACTIONS.has(output.action)) {
    return { plan: output.action === "block_address" ? { kind: "block_address" } : { kind: "suppress" }, eligibility };
  }
  if (output.action === "draft_reply") {
    return { plan: { kind: "draft", review: eligibility.status !== "eligible", reason: eligibility.status === "eligible" ? null : eligibility.reason }, eligibility };
  }
  if (eligibility.status !== "eligible") return { plan: { kind: "review", reason: `${why} (${eligibility.reason})` }, eligibility };

  const request = output.reply_intelligence?.calendar_request ?? null;
  const proposal = options.proposal;
  switch (output.action) {
    case "request_availability":
      return { plan: { kind: "availability" }, eligibility };
    case "request_booking": {
      if (!options.automaticBooking) return { plan: { kind: "review", reason: `${why} (booking is not automatic here)` }, eligibility };
      const wanted = request?.start ? Date.parse(request.start) : Number.NaN;
      const slot = proposal?.status === "proposed"
        ? proposal.slots.find((item) => Math.abs(Date.parse(item.start) - wanted) <= 60_000)
        : undefined;
      if (!proposal || !request || request.request_id !== proposal.id || !slot
        || (request.attendee_email ?? "").toLowerCase() !== proposal.email.toLowerCase()
        || Date.parse(slot.start) <= options.now.getTime()
        || (request.end && Math.abs(Date.parse(request.end) - Date.parse(slot.end)) > 60_000)) {
        return { plan: { kind: "review", reason: `${why} (the request does not match an open verified slot)` }, eligibility };
      }
      return { plan: { kind: "book", proposalId: proposal.id, start: slot.start, end: slot.end }, eligibility };
    }
    case "request_cancellation":
      if (!options.automaticBooking || !proposal || proposal.status !== "booked" || !proposal.providerUid
        || request?.existing_event_id !== proposal.providerUid) {
        return { plan: { kind: "review", reason: `${why} (the cancellation does not match the booked event)` }, eligibility };
      }
      return { plan: { kind: "cancel", proposalId: proposal.id }, eligibility };
    case "defer": {
      const until = output.next_action.due_at ? new Date(output.next_action.due_at) : null;
      if (!until || !Number.isFinite(until.getTime()) || until <= options.now) return { plan: { kind: "review", reason: `${why} (no future date to defer to)` }, eligibility };
      return { plan: { kind: "defer", until }, eligibility };
    }
    case "close":
      return { plan: { kind: "close" }, eligibility };
    default:
      return { plan: { kind: "review", reason: why }, eligibility };
  }
}

/**
 * The checks a fallback (CRM writer) draft must pass on a V2 conversation:
 * the same booking rule as the agent, and the record's person as the only
 * recipient unless the thread itself named another. Errors fail the draft.
 */
export function fallbackDraftIssues(draft: { subject: string | null; bodyText: string; toEmail: string | null }, record: V2Record, conversationAddresses: string[]) {
  const errors: string[] = [];
  if (!draft.bodyText.trim()) errors.push("The fallback draft is empty.");
  if (!draft.subject?.trim()) errors.push("The fallback draft has no subject.");
  if (statesUnconfirmedBooking(draft.bodyText) && !calendarVerified(record)) errors.push("The fallback draft states a booking the calendar has not confirmed.");
  const to = draft.toEmail?.toLowerCase() ?? null;
  const person = record.person.email?.toLowerCase() ?? null;
  if (to && to !== person && !conversationAddresses.map((address) => address.toLowerCase()).includes(to)) {
    errors.push("The fallback draft is addressed to someone outside the conversation.");
  }
  return errors;
}

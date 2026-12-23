import { describe, expect, test } from "bun:test";
import { detectsComplaintOrBareStop, detectsExplicitDncIntent } from "@/lib/crm/optOut";
import type { ProposalView } from "@/lib/scheduling/v2Verify";
import { fallbackDraftIssues, planV2Reply, v2ReplyGuard } from "./reply";
import type { V2Output, V2Record } from "./types";

const record = (over: Partial<V2Record["context"]> = {}) => ({
  context: { now: "2026-12-16T00:00:00Z", mode: "live", fixture: false, ...over },
  person: { email: "asha@example.test" }, calendar: null,
}) as unknown as V2Record;
const output = (action: string, over: Partial<V2Output> = {}) => ({
  action, reason_code: "TEST", review_required: false, history_draft: null,
  next_action: { action: "no_action", sequence_complete: false, due_at: null }, reply_intelligence: { calendar_request: null }, ...over,
}) as unknown as V2Output;
const slot = { start: "2026-12-22T05:30:00.000Z", end: "2026-12-22T05:45:00.000Z" };
const proposed: ProposalView = { id: "p1", status: "proposed", email: "asha@example.test", timezone: "Asia/Kolkata", slots: [slot], selected: null, providerUid: null };
const now = new Date("2026-12-16T00:00:00Z");
const booking = (over: Record<string, unknown> = {}) => output("request_booking", {
  next_action: { action: "create_calendar_event", sequence_complete: false, due_at: null },
  reply_intelligence: { calendar_request: { operation: "book", request_id: "p1", start: slot.start, end: slot.end, attendee_email: "asha@example.test", ...over } },
} as never);

describe("v2ReplyGuard and the opt-out detector", () => {
  test("blocks before any model", () => {
    const clear = { doNotContact: false, addressSuppressed: false, enrollmentStatus: "reply_received", latestText: "Sounds good" };
    expect(v2ReplyGuard(clear)).toBeNull();
    expect(v2ReplyGuard({ ...clear, doNotContact: true })).toBe("do_not_contact");
    expect(v2ReplyGuard({ ...clear, addressSuppressed: true })).toBe("address_blocked");
    expect(v2ReplyGuard({ ...clear, enrollmentStatus: "bounced" })).toBe("enrollment_stopped");
    expect(v2ReplyGuard({ ...clear, latestText: "STOP" })).toBe("opt_out");
    expect(v2ReplyGuard({ ...clear, latestText: "Please unsubscribe me." })).toBe("opt_out");
  });
  test("a bare stop or complaint matches; a mention does not", () => {
    expect(detectsComplaintOrBareStop("Stop.\n\nOn Mon, Dec 14, Team wrote:\n> Reply stop to end follow-ups.")).toBe(true);
    expect(detectsComplaintOrBareStop("This is spam")).toBe(true);
    expect(detectsComplaintOrBareStop("We can't stop the line for training, but Tuesday works.")).toBe(false);
    expect(detectsExplicitDncIntent("How do I unsubscribe a colleague?")).toBe(false);
  });
});

describe("planV2Reply", () => {
  const options = { automaticBooking: true, proposal: proposed, now };
  test("a draft waits for a person unless eligible; a preview never sends", () => {
    const draft = output("draft_reply", { history_draft: {} as never, next_action: { action: "queue_for_validation", sequence_complete: false, due_at: null } });
    expect(planV2Reply(draft, record(), options).plan).toEqual({ kind: "draft", review: false, reason: null });
    expect(planV2Reply({ ...draft, review_required: true }, record(), options).plan).toMatchObject({ kind: "draft", review: true });
    expect(planV2Reply(draft, record({ mode: "preview" }), options).plan).toMatchObject({ kind: "draft", review: true, reason: "preview_only" });
  });
  test("protective actions apply even from a preview", () => {
    expect(planV2Reply(output("suppress", { next_action: { action: "suppress_person" } } as never), record({ mode: "preview" }), options).plan.kind).toBe("suppress");
    expect(planV2Reply(output("block_address", { next_action: { action: "block_address" } } as never), record(), options).plan.kind).toBe("block_address");
  });
  test("a booking runs only for the exact open slot, request id and attendee, where booking is automatic", () => {
    expect(planV2Reply(booking(), record(), options).plan).toEqual({ kind: "book", proposalId: "p1", start: slot.start, end: slot.end });
    expect(planV2Reply(booking({ request_id: "other" }), record(), options).plan.kind).toBe("review");
    expect(planV2Reply(booking({ start: "2026-12-22T06:30:00.000Z" }), record(), options).plan.kind).toBe("review");
    expect(planV2Reply(booking({ attendee_email: "boss@example.test" }), record(), options).plan.kind).toBe("review");
    expect(planV2Reply(booking(), record(), { ...options, automaticBooking: false }).plan.kind).toBe("review");
    expect(planV2Reply(booking(), record(), { ...options, now: new Date("2026-12-23T00:00:00Z") }).plan.kind).toBe("review");
    expect(planV2Reply(booking(), record({ mode: "preview" }), options).plan.kind).toBe("review");
  });
  test("a reschedule is always a person's; a cancellation needs the booked event id", () => {
    const reschedule = output("request_reschedule", { next_action: { action: "update_calendar_event" } } as never);
    expect(planV2Reply(reschedule, record(), options).plan.kind).toBe("review");
    const booked: ProposalView = { ...proposed, status: "booked", providerUid: "evt1", selected: slot };
    const cancel = (id: string) => output("request_cancellation", { next_action: { action: "cancel_calendar_event" },
      reply_intelligence: { calendar_request: { operation: "cancel", existing_event_id: id } } } as never);
    expect(planV2Reply(cancel("evt1"), record(), { ...options, proposal: booked }).plan).toEqual({ kind: "cancel", proposalId: "p1" });
    expect(planV2Reply(cancel("evt9"), record(), { ...options, proposal: booked }).plan.kind).toBe("review");
  });
  test("a deferral needs a future date", () => {
    const defer = (due: string | null) => output("defer", { next_action: { action: "defer", due_at: due } } as never);
    expect(planV2Reply(defer("2027-01-05T03:30:00Z"), record(), options).plan).toMatchObject({ kind: "defer" });
    expect(planV2Reply(defer(null), record(), options).plan.kind).toBe("review");
    expect(planV2Reply(defer("2026-01-01T00:00:00Z"), record(), options).plan.kind).toBe("review");
  });
});

describe("fallbackDraftIssues", () => {
  test("the fallback writer may not claim a booking or write to a stranger", () => {
    const ok = { subject: "Re: hello", bodyText: "Thanks, Tuesday works. I will send an invitation once the calendar confirms.", toEmail: null };
    expect(fallbackDraftIssues(ok, record(), [])).toEqual([]);
    expect(fallbackDraftIssues({ ...ok, bodyText: "Great, the meeting is booked for Tuesday." }, record(), []).length).toBe(1);
    expect(fallbackDraftIssues({ ...ok, toEmail: "stranger@example.test" }, record(), []).length).toBe(1);
    expect(fallbackDraftIssues({ ...ok, toEmail: "colleague@example.test" }, record(), ["colleague@example.test"])).toEqual([]);
  });
});

/**
 * What the V2 reply agent may say and do about a meeting (pure). A booking is
 * "booked" only when the provider-settled proposal and its CRM meeting match
 * the exact request: the request id (the proposal id), start and end within a
 * minute, the time zone, the attendee and a provider event id. Anything less
 * is pending, and a draft may only say the invitation is awaiting confirmation.
 *
 * Package README: "A callback must confirm event ID/status/participants/
 * start/end and match the pending request before setting booked."
 */
import type { Slot } from "./schema";

export type ProposalView = {
  id: string; status: "proposed" | "link" | "submitting" | "uncertain" | "booked" | "closed";
  email: string; timezone: string; slots: Slot[]; selected: Slot | null; providerUid: string | null;
  updatedAt?: Date;
};
export type MeetingView = {
  providerBookingUid: string | null; status: "booked" | "cancelled"; startAt: Date; endAt: Date; meetingTimezone: string | null;
};
export type BookingRequest = {
  requestId: string | null; start: string | null; end: string | null; timezone: string | null; attendeeEmail: string | null;
};
export type BookingVerification = { status: "confirmed" | "pending" | "mismatch"; reasons: string[] };

const MINUTE = 60_000;
const lower = (value: string | null | undefined) => value?.trim().toLowerCase() ?? null;
const near = (a: string | Date | null, b: Date | string | null) => {
  if (!a || !b) return false;
  const x = new Date(a).getTime(); const y = new Date(b).getTime();
  return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) <= MINUTE;
};

/**
 * Matches a settled booking against the exact request and the record's person.
 * `allowedAttendees` are the approved To/Cc of the conversation besides the person.
 */
export function verifyBooking(
  request: BookingRequest,
  proposal: ProposalView | null,
  meeting: MeetingView | null,
  person: { email: string | null; allowedAttendees?: string[] },
): BookingVerification {
  const reasons: string[] = [];
  if (!proposal) return { status: "mismatch", reasons: ["No proposal exists for this request."] };
  if (!request.requestId || request.requestId !== proposal.id) reasons.push("The request id is not this proposal.");
  const attendees = new Set([lower(person.email), ...(person.allowedAttendees ?? []).map(lower)].filter(Boolean));
  if (!attendees.has(lower(proposal.email))) reasons.push("The proposal's attendee is not the record's person.");
  if (request.attendeeEmail && lower(request.attendeeEmail) !== lower(proposal.email)) reasons.push("The requested attendee differs from the proposal's.");
  if (request.timezone && request.timezone !== proposal.timezone) reasons.push("The time zone differs from the proposal's.");
  if (reasons.length) return { status: "mismatch", reasons };

  if (proposal.status === "closed") return { status: "mismatch", reasons: ["The proposal is closed."] };
  if (proposal.status !== "booked") return { status: "pending", reasons: [`The provider has not confirmed (${proposal.status}).`] };
  if (!proposal.providerUid) return { status: "pending", reasons: ["The provider event id is missing."] };
  if (!meeting || meeting.providerBookingUid !== proposal.providerUid) return { status: "pending", reasons: ["No CRM meeting carries the provider event id."] };
  if (meeting.status !== "booked") return { status: "mismatch", reasons: ["The meeting was cancelled."] };
  if (request.start && !near(request.start, meeting.startAt)) reasons.push("The start differs from the provider's by more than a minute.");
  if (request.end && !near(request.end, meeting.endAt)) reasons.push("The end differs from the provider's by more than a minute.");
  if (proposal.selected && !near(proposal.selected.start, meeting.startAt)) reasons.push("The provider's start is not the selected slot.");
  if (meeting.meetingTimezone && meeting.meetingTimezone !== proposal.timezone) reasons.push("The provider's time zone differs.");
  return reasons.length ? { status: "mismatch", reasons } : { status: "confirmed", reasons: [] };
}

export type V2MeetingStatus =
  | "none" | "availability_pending" | "slots_offered" | "booking_pending" | "booked" | "reschedule_pending"
  | "cancellation_pending" | "cancelled" | "unknown";

/**
 * The meeting state the agent is shown. An invitation whose times have all
 * passed is expired: shown as none, so the agent may ask for availability
 * again; a booking whose meeting has ended is history, also none.
 */
export function v2MeetingState(proposal: ProposalView | null, meeting: MeetingView | null, now: Date): {
  status: V2MeetingStatus; expired: boolean; slots: Slot[];
} {
  if (!proposal) return { status: meeting?.status === "cancelled" ? "cancelled" : "none", expired: false, slots: [] };
  const future = proposal.slots.filter((slot) => Date.parse(slot.start) > now.getTime());
  switch (proposal.status) {
    case "proposed":
      return future.length ? { status: "slots_offered", expired: false, slots: future } : { status: "none", expired: true, slots: [] };
    case "link":
      return { status: "slots_offered", expired: false, slots: [] };
    case "submitting":
    case "uncertain":
      return proposal.selected && Date.parse(proposal.selected.start) <= now.getTime()
        ? { status: "unknown", expired: true, slots: [] }
        : { status: "booking_pending", expired: false, slots: [] };
    case "booked":
      if (meeting && meeting.status === "booked" && meeting.endAt.getTime() <= now.getTime()) return { status: "none", expired: false, slots: [] };
      return { status: meeting?.status === "cancelled" ? "cancelled" : "booked", expired: false, slots: [] };
    default:
      return { status: "none", expired: false, slots: [] };
  }
}

/** A stable id for a verified free slot, so the agent can cite it and the server can map it back. */
export const slotId = (proposalId: string, slot: Slot) => `${proposalId}:${new Date(slot.start).toISOString()}`;

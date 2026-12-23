import { describe, expect, test } from "bun:test";
import { v2MeetingState, verifyBooking, type MeetingView, type ProposalView } from "./v2Verify";

const slot = { start: "2026-12-22T05:30:00.000Z", end: "2026-12-22T05:45:00.000Z" };
const proposal = (over: Partial<ProposalView> = {}): ProposalView => ({
  id: "p1", status: "booked", email: "asha@example.test", timezone: "Asia/Kolkata", slots: [slot], selected: slot, providerUid: "evt1", ...over,
});
const meeting = (over: Partial<MeetingView> = {}): MeetingView => ({
  providerBookingUid: "evt1", status: "booked", startAt: new Date(slot.start), endAt: new Date(slot.end), meetingTimezone: "Asia/Kolkata", ...over,
});
const request = { requestId: "p1", start: slot.start, end: slot.end, timezone: "Asia/Kolkata", attendeeEmail: "asha@example.test" };
const person = { email: "Asha@Example.test" };

describe("verifyBooking", () => {
  test("confirms only an exact, provider-settled match", () => {
    expect(verifyBooking(request, proposal(), meeting(), person)).toEqual({ status: "confirmed", reasons: [] });
  });
  test("a start or end off by more than a minute is a mismatch", () => {
    expect(verifyBooking({ ...request, start: "2026-12-22T05:32:00.000Z" }, proposal(), meeting(), person).status).toBe("mismatch");
    expect(verifyBooking({ ...request, end: "2026-12-22T06:00:00.000Z" }, proposal(), meeting(), person).status).toBe("mismatch");
    expect(verifyBooking({ ...request, start: "2026-12-22T05:30:40.000Z" }, proposal(), meeting(), person).status).toBe("confirmed");
  });
  test("another request id, attendee or time zone never confirms", () => {
    expect(verifyBooking({ ...request, requestId: "p2" }, proposal(), meeting(), person).status).toBe("mismatch");
    expect(verifyBooking({ ...request, attendeeEmail: "other@example.test" }, proposal(), meeting(), person).status).toBe("mismatch");
    expect(verifyBooking(request, proposal(), meeting(), { email: "other@example.test" }).status).toBe("mismatch");
    expect(verifyBooking({ ...request, timezone: "UTC" }, proposal(), meeting(), person).status).toBe("mismatch");
  });
  test("a booking the provider has not settled is pending", () => {
    expect(verifyBooking(request, proposal({ status: "submitting" }), null, person).status).toBe("pending");
    expect(verifyBooking(request, proposal({ status: "uncertain" }), null, person).status).toBe("pending");
    expect(verifyBooking(request, proposal({ providerUid: null }), null, person).status).toBe("pending");
    expect(verifyBooking(request, proposal(), meeting({ providerBookingUid: "evt2" }), person).status).toBe("pending");
  });
  test("a cancelled meeting or closed proposal is a mismatch", () => {
    expect(verifyBooking(request, proposal(), meeting({ status: "cancelled" }), person).status).toBe("mismatch");
    expect(verifyBooking(request, proposal({ status: "closed" }), null, person).status).toBe("mismatch");
    expect(verifyBooking(request, null, null, person).status).toBe("mismatch");
  });
});

describe("v2MeetingState", () => {
  const before = new Date("2026-12-20T00:00:00Z");
  const after = new Date("2026-12-23T00:00:00Z");
  test("offered slots, and an expired invitation once every time passed", () => {
    expect(v2MeetingState(proposal({ status: "proposed", selected: null, providerUid: null }), null, before)).toMatchObject({ status: "slots_offered", expired: false });
    expect(v2MeetingState(proposal({ status: "proposed", selected: null, providerUid: null }), null, after)).toEqual({ status: "none", expired: true, slots: [] });
  });
  test("an in-flight booking past its start is unknown and expired, not booked", () => {
    expect(v2MeetingState(proposal({ status: "submitting" }), null, before).status).toBe("booking_pending");
    expect(v2MeetingState(proposal({ status: "uncertain" }), null, after)).toMatchObject({ status: "unknown", expired: true });
  });
  test("booked until the meeting ends", () => {
    expect(v2MeetingState(proposal(), meeting(), before).status).toBe("booked");
    expect(v2MeetingState(proposal(), meeting(), after).status).toBe("none");
    expect(v2MeetingState(null, null, before).status).toBe("none");
  });
});

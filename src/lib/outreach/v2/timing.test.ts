import { describe, expect, test } from "bun:test";
import { campaignContext, contextFacts, contextSummary, defaultContext, type CampaignContext } from "./context";
import { plannedStageDay, stageTiming, zonedTimeToUtc } from "./timing";
import { isV2Campaign } from "./version";

const event = (overrides: Partial<CampaignContext> = {}): CampaignContext => ({
  ...defaultContext("event", "Asia/Kolkata"), eventName: "IMTEX 2027", eventStart: "2027-01-22", eventEnd: "2027-01-28",
  eventLocation: "Bengaluru", primaryOffering: "Technical training", objective: "Meet at the event", ...overrides,
});

describe("campaign context", () => {
  test("validates each type's required fields", () => {
    expect(campaignContext.safeParse(event()).success).toBe(true);
    expect(campaignContext.safeParse(event({ eventName: null })).success).toBe(false);
    expect(campaignContext.safeParse(event({ eventEnd: "2027-01-01" })).success).toBe(false);
    expect(campaignContext.safeParse({ ...defaultContext("corporate"), primaryOffering: "x", objective: "y", eventName: "No" }).success).toBe(false);
    expect(campaignContext.safeParse({ ...defaultContext("occasion"), primaryOffering: "x", objective: "y" }).success).toBe(false);
    expect(campaignContext.safeParse({ ...event(), schedule: { kind: "corporate", days: [0, 3, 7, 12, 18] } }).success).toBe(false);
    expect(campaignContext.safeParse({ ...event(), timezone: "Mars/Olympus" }).success).toBe(false);
    expect(campaignContext.safeParse({ ...event(), schedule: { kind: "event", beforeStart: [7, 14, 21, 2], afterEnd: 2 } }).success).toBe(false);
  });

  test("derives days until, upcoming, live and past in the campaign's zone", () => {
    expect(contextFacts(event(), new Date("2027-01-01T00:00:00Z"))).toMatchObject({ daysUntil: 21, isUpcoming: true, isLive: false, isPast: false });
    expect(contextFacts(event(), new Date("2027-01-25T06:00:00Z"))).toMatchObject({ isLive: true, isPast: false });
    expect(contextFacts(event(), new Date("2027-01-29T06:00:00Z"))).toMatchObject({ isPast: true });
    expect(contextSummary(event(), "IMTEX outreach")).toBe("Event Outreach · IMTEX outreach · IMTEX 2027 · 2027-01-22 to 2027-01-28 · Bengaluru · Offering: Technical training");
  });

  test("only an explicit architecture marks a V2 campaign", () => {
    expect(isV2Campaign({ intelligence: { context: event() } })).toBe(true);
    expect(isV2Campaign({ intelligence: { context: { ...event(), architecture: "v1" } } })).toBe(false);
    expect(isV2Campaign({ intelligence: {} })).toBe(false);
    expect(isV2Campaign(null)).toBe(false);
  });
});

describe("stage timing", () => {
  const corporate: CampaignContext = { ...defaultContext("corporate", "America/New_York"), primaryOffering: "x", objective: "y" };

  test("corporate stages fall on days 0/3/7/12/18 after the first send", () => {
    const first = new Date("2027-03-01T15:00:00Z");
    expect([1, 2, 3, 4].map((stage) => plannedStageDay(corporate, stage, first))).toEqual(["2027-03-04", "2027-03-08", "2027-03-13", "2027-03-19"]);
    expect(stageTiming({ context: corporate, stage: 0, now: first, firstSentAt: null, lastSentAt: null }).status).toBe("due");
  });

  test("event stages are 21/14/7/2 days before the start and FU4 two days after the end", () => {
    expect([0, 1, 2, 3, 4].map((stage) => plannedStageDay(event(), stage, null))).toEqual(["2027-01-01", "2027-01-08", "2027-01-15", "2027-01-20", "2027-01-30"]);
  });

  test("a missing date holds date-based stages for review", () => {
    expect(stageTiming({ context: event({ eventStart: null, eventEnd: null }), stage: 0, now: new Date(), firstSentAt: null, lastSentAt: null }))
      .toEqual({ status: "hold", reason: "date_missing" });
  });

  test("a pre-event stage after the event started is missed, never sent late", () => {
    const timing = stageTiming({ context: event(), stage: 2, now: new Date("2027-01-23T05:00:00Z"), firstSentAt: null, lastSentAt: new Date("2027-01-10T05:00:00Z") });
    expect(timing.status).toBe("missed");
  });

  test("no catch-up burst: a late enrollment waits the minimum gap between stages", () => {
    // Enrolled on 15 Jan: stage 0 goes now; stage 1 (planned 8 Jan) is overdue but waits 48 h after it.
    const sent = new Date("2027-01-15T04:00:00Z");
    const timing = stageTiming({ context: event(), stage: 1, now: new Date("2027-01-15T04:05:00Z"), firstSentAt: sent, lastSentAt: sent });
    expect(timing).toEqual({ status: "wait", dueAt: new Date("2027-01-17T04:00:00Z") });
    // A stage whose gap would push it past the event start is missed rather than squeezed in.
    const late = new Date("2027-01-20T12:00:00Z");
    expect(stageTiming({ context: event(), stage: 3, now: late, firstSentAt: late, lastSentAt: late }).status).toBe("missed");
  });

  test("a changed event date moves the unsent stages", () => {
    const moved = event({ eventStart: "2027-02-10", eventEnd: "2027-02-12" });
    expect(plannedStageDay(moved, 1, null)).toBe("2027-01-27");
    const timing = stageTiming({ context: moved, stage: 1, now: new Date("2027-01-20T00:00:00Z"), firstSentAt: null, lastSentAt: new Date("2027-01-01T00:00:00Z") });
    expect(timing.status).toBe("wait");
  });

  test("time zones: 09:00 local across a DST change and at midnight boundaries", () => {
    expect(zonedTimeToUtc("2027-03-13", 9, "America/New_York").toISOString()).toBe("2027-03-13T14:00:00.000Z");
    expect(zonedTimeToUtc("2027-03-15", 9, "America/New_York").toISOString()).toBe("2027-03-15T13:00:00.000Z");
    expect(zonedTimeToUtc("2027-03-14", 2, "America/New_York").toISOString()).toBe("2027-03-14T07:00:00.000Z");
    expect(zonedTimeToUtc("2027-01-01", 0, "Asia/Kolkata").toISOString()).toBe("2026-12-31T18:30:00.000Z");
    // 23:30 UTC on 31 Dec is already 1 Jan in Kolkata: the event's day count uses the campaign's zone.
    expect(contextFacts(event({ eventStart: "2027-01-01", eventEnd: "2027-01-01" }), new Date("2026-12-31T23:30:00Z")).isLive).toBe(true);
  });

  test("occasion greetings go stale two days after the occasion", () => {
    const christmas: CampaignContext = { ...defaultContext("occasion", "Asia/Kolkata"), occasionName: "Christmas", occasionDate: "2026-12-25", primaryOffering: "x", objective: "y" };
    expect(plannedStageDay(christmas, 0, null)).toBe("2026-12-24");
    expect(stageTiming({ context: christmas, stage: 0, now: new Date("2026-12-28T00:00:00Z"), firstSentAt: null, lastSentAt: null }).status).toBe("missed");
    expect(stageTiming({ context: christmas, stage: 0, now: new Date("2026-12-24T05:00:00Z"), firstSentAt: null, lastSentAt: null }).status).toBe("due");
  });
});

import { describe, expect, test } from "bun:test";
import * as rules from "./rules";

describe("analytics rules", () => {
  test("Emailit statuses map to event types; others are not events", () => {
    expect(rules.emailEventTypeFor("email.delivered")).toBe("delivered");
    expect(rules.emailEventTypeFor("loaded")).toBe("opened");
    expect(rules.emailEventTypeFor("email.clicked")).toBe("clicked");
    expect(rules.emailEventTypeFor("bounced")).toBe("bounced");
    expect(rules.emailEventTypeFor("complained")).toBe("complained");
    expect(rules.emailEventTypeFor("unsubscribed")).toBe("unsubscribed");
    expect(rules.emailEventTypeFor("sent")).toBeNull();
    expect(rules.emailEventTypeFor("queued")).toBeNull();
  });

  test("machine opens are recognised only from an explicit marker", () => {
    expect(rules.isMachineEvent({ is_bot: true })).toBe(true);
    expect(rules.isMachineEvent({ apple_mpp: "true" })).toBe(true);
    expect(rules.isMachineEvent({ is_bot: false })).toBe(false);
    expect(rules.isMachineEvent(null)).toBe(false);
  });

  test("a moment's day follows the organization's time zone, UTC when unknown", () => {
    const at = new Date("2026-03-01T02:30:00Z");
    expect(rules.dayIn(at, "UTC")).toBe("2026-03-01");
    expect(rules.dayIn(at, "America/New_York")).toBe("2026-02-28");
    expect(rules.dayIn(at, "Asia/Kolkata")).toBe("2026-03-01");
    expect(rules.dayIn(at, "Not/AZone")).toBe("2026-03-01");
  });

  test("earlier is LEAST with nulls ignored", () => {
    const a = new Date("2026-01-01T10:00:00Z");
    const b = new Date("2026-01-01T09:00:00Z");
    expect(rules.earlier(a, b)).toBe(b);
    expect(rules.earlier(null, a)).toBe(a);
    expect(rules.earlier(a, undefined)).toBe(a);
    expect(rules.earlier(null, null)).toBeNull();
  });

  test("affected days: none when unmoved, the new day when first set, both when it crosses a day", () => {
    const late = new Date("2026-01-02T01:00:00Z");
    const sameDay = new Date("2026-01-02T00:30:00Z");
    const dayBefore = new Date("2026-01-01T23:00:00Z");
    expect(rules.affectedDays(late, late, "UTC")).toEqual([]);
    expect(rules.affectedDays(null, null, "UTC")).toEqual([]);
    expect(rules.affectedDays(null, late, "UTC")).toEqual(["2026-01-02"]);
    expect(rules.affectedDays(late, sameDay, "UTC")).toEqual(["2026-01-02"]);
    expect(rules.affectedDays(late, dayBefore, "UTC")).toEqual(["2026-01-02", "2026-01-01"]);
    // The same move inside one New York day touches one day only.
    expect(rules.affectedDays(late, dayBefore, "America/New_York")).toEqual(["2026-01-01"]);
  });

  test("roll-up keys round-trip, and actions may hold colons", () => {
    const daily = { campaignId: "0b3f2c4e-8d1a-4c2b-9f3e-1a2b3c4d5e6f", channel: "email" as const, day: "2026-12-01" };
    expect(rules.parseDailyKey(rules.dailyKey(daily))).toEqual(daily);
    expect(rules.parseDailyKey("daily:not-a-uuid:email:2026-12-01")).toBeNull();
    expect(rules.parseDailyKey("daily:0b3f2c4e-8d1a-4c2b-9f3e-1a2b3c4d5e6f:fax:2026-12-01")).toBeNull();
    const usage = { provider: "openrouter", action: "crm:draft", day: "2026-12-01" };
    expect(rules.parseUsageKey(rules.usageKey(usage))).toEqual(usage);
    expect(rules.parseUsageKey("usage:openrouter:2026-12-01")).toBeNull();
  });

  test("providers map to the API Usage options, unknown ones to Other", () => {
    expect(rules.providerLabel("OpenRouter")).toBe("OpenRouter");
    expect(rules.providerLabel("email-verify")).toBe("EmailVerify");
    expect(rules.providerLabel("somebody")).toBe("Other");
  });

  test("daysBetween is inclusive and empty when reversed", () => {
    expect(rules.daysBetween("2026-02-27", "2026-03-01")).toEqual(["2026-02-27", "2026-02-28", "2026-03-01"]);
    expect(rules.daysBetween("2026-03-02", "2026-03-01")).toEqual([]);
  });

  test("metrics compare field by field", () => {
    const a = rules.emptyMetrics();
    expect(rules.sameMetrics(a, rules.emptyMetrics())).toBe(true);
    expect(rules.sameMetrics(a, { ...a, replies: 1 })).toBe(false);
  });
});

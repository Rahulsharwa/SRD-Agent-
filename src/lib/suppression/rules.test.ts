import { describe, expect, test } from "bun:test";
import { freshnessOf } from "./freshness";
import { eligibilityOf, listReasonFor, scopeFor, type EligibilityFacts } from "./rules";

describe("suppression scope by event", () => {
  test("bounces and provider blocks are the address only", () => {
    expect(scopeFor("hard_bounce")).toBe("address");
    expect(scopeFor("provider_suppressed")).toBe("address");
  });
  test("unsubscribe, complaint and Do Not Contact are the whole person", () => {
    expect(scopeFor("unsubscribe")).toBe("person");
    expect(scopeFor("complaint")).toBe("person");
    expect(scopeFor("do_not_contact")).toBe("person");
  });
  test("list reasons", () => {
    expect(listReasonFor("hard_bounce")).toBe("bounced");
    expect(listReasonFor("unsubscribe")).toBe("unsubscribed");
    expect(listReasonFor("complaint")).toBe("complaint");
  });
});

describe("Outreach Eligibility", () => {
  const ok: EligibilityFacts = {
    doNotContact: false, email: "ana@example.com", addressSuppressed: false,
    verification: null, verificationRequired: false, organizationPaused: false,
  };
  test("eligible by default", () => expect(eligibilityOf(ok)).toBe("eligible"));
  test("a person block outranks everything", () => {
    expect(eligibilityOf({ ...ok, doNotContact: true, addressSuppressed: true, email: null })).toBe("person_suppressed");
  });
  test("an address block outranks data problems", () => {
    expect(eligibilityOf({ ...ok, addressSuppressed: true, verification: "invalid" })).toBe("address_suppressed");
  });
  test("missing, malformed or invalid addresses", () => {
    expect(eligibilityOf({ ...ok, email: null })).toBe("invalid_email");
    expect(eligibilityOf({ ...ok, email: "not-an-email" })).toBe("invalid_email");
    expect(eligibilityOf({ ...ok, verification: "invalid" })).toBe("invalid_email");
  });
  test("verification required", () => {
    expect(eligibilityOf({ ...ok, verificationRequired: true, verification: "risky" })).toBe("verification_required");
    expect(eligibilityOf({ ...ok, verificationRequired: true, verification: "valid" })).toBe("eligible");
  });
  test("a paused organization", () => expect(eligibilityOf({ ...ok, organizationPaused: true })).toBe("temporarily_paused"));
});

describe("suppression freshness", () => {
  const rules = { warningMinutes: 10, pauseMinutes: 15 };
  const now = new Date("2026-12-12T12:00:00Z");
  const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  test("not applicable before any table has synced", () => {
    expect(freshnessOf([], rules, now)).toMatchObject({ state: "not_applicable", pause: false });
    expect(freshnessOf([null, null], rules, now)).toMatchObject({ state: "not_applicable", pause: false });
  });
  test("fresh, warning and paused by the oldest table", () => {
    expect(freshnessOf([ago(1), ago(5)], rules, now)).toMatchObject({ state: "fresh", ageMinutes: 5, pause: false });
    expect(freshnessOf([ago(1), ago(12)], rules, now)).toMatchObject({ state: "warning", pause: false });
    expect(freshnessOf([ago(1), ago(20)], rules, now)).toMatchObject({ state: "paused", pause: true });
  });
  test("one table never reconciled while others are pauses", () => {
    expect(freshnessOf([ago(1), null], rules, now)).toMatchObject({ state: "paused", pause: true });
  });
});

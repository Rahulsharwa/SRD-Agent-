import { describe, expect, test } from "bun:test";
import { outboundTestMode } from "@/lib/outbound/testMode";
import { dailyCapacity, EMAILIT_WORKSPACE_DAILY_LIMIT, scheduleChecks, sendingChecks, testModeCheck, type SenderFacts } from "./checks";

const emailitReady: NonNullable<SenderFacts["emailit"]> = {
  email: "training@example.com", status: "connected", apiVerified: true, sendingVerified: true, dailySendLimit: 30,
  webhookReady: true, webhookSaved: true, live: "ok",
};
const emailit = (patch: Partial<NonNullable<SenderFacts["emailit"]>> = {}, rest: Partial<SenderFacts> = {}): SenderFacts => ({
  provider: "emailit", emailit: { ...emailitReady, ...patch },
  gmail: { googleConnected: false, selected: [] }, available: { emailit: 1, gmail: 0 }, publicHttps: true, ...rest,
});
const ids = (facts: SenderFacts) => sendingChecks(facts).map((check) => check.id);

describe("sendingChecks: Emailit", () => {
  test("a verified sender with a signed webhook passes, and Google Workspace is never asked for", () => {
    expect(sendingChecks(emailit())).toEqual([]);
    expect(sendingChecks(emailit()).some((check) => /google/i.test(check.message))).toBe(false);
  });
  test("each Emailit problem is named on its own", () => {
    expect(ids(emailit({ live: "key_rejected" }))).toEqual(["emailit-key"]);
    expect(ids(emailit({ live: "domain_unverified", sendingVerified: false }))).toEqual(["emailit-domain"]);
    expect(ids(emailit({ status: "disabled" }))).toEqual(["emailit-disabled"]);
    expect(ids(emailit({ dailySendLimit: 0 }))).toEqual(["emailit-limit"]);
    expect(ids(emailit({ webhookReady: false }))).toEqual(["emailit-webhook"]);
    expect(ids(emailit({}, { publicHttps: false }))).toEqual(["public-url"]);
  });
  test("an unreachable API does not block a sender verified before", () => {
    expect(ids(emailit({ live: "unreachable" }))).toEqual([]);
    expect(ids(emailit({ live: "unreachable", apiVerified: false }))).toEqual(["emailit-unreachable"]);
  });
  test("a webhook saved but never heard from says to send the test event", () => {
    const [check] = sendingChecks(emailit({ webhookReady: false, webhookSaved: true }));
    expect(check.message).toContain("test event");
    expect(check.group).toBe("Replies");
  });
  test("a deleted sender asks for another", () => {
    expect(ids({ ...emailit(), emailit: null })).toEqual(["emailit-missing"]);
  });
});

describe("sendingChecks: Google Workspace", () => {
  const gmail = (rest: Partial<SenderFacts> = {}): SenderFacts => ({ provider: "gmail", emailit: null,
    gmail: { googleConnected: true, selected: [{ email: "a@example.com", status: "connected", dailySendLimit: 40 }] },
    available: { emailit: 0, gmail: 1 }, publicHttps: true, ...rest });
  test("connected Workspace with a usable mailbox passes", () => expect(sendingChecks(gmail())).toEqual([]));
  test("no Gmail mailbox but an Emailit sender: choose a sender, not 'Connect Google Workspace'", () => {
    const checks = sendingChecks(gmail({ gmail: { googleConnected: false, selected: [] }, available: { emailit: 1, gmail: 0 } }));
    expect(checks.map((check) => check.id)).toEqual(["sender-none"]);
    expect(checks[0].message).not.toMatch(/connect google/i);
    expect(checks[0].fix).toEqual({ step: "setup", label: "Choose a sender" });
  });
  test("integration off or no usable mailbox", () => {
    expect(ids(gmail({ gmail: { googleConnected: false, selected: [{ email: "a@example.com", status: "connected", dailySendLimit: 40 }] } }))).toEqual(["google"]);
    expect(ids(gmail({ gmail: { googleConnected: true, selected: [{ email: "a@example.com", status: "connected", dailySendLimit: 0 }] } }))).toEqual(["gmail-mailbox"]);
  });
});

describe("dailyCapacity", () => {
  test("Emailit is the sender's limit, capped at the workspace limit", () => {
    expect(dailyCapacity(emailit())).toBe(30);
    expect(dailyCapacity(emailit({ dailySendLimit: 99_999 }))).toBe(EMAILIT_WORKSPACE_DAILY_LIMIT);
  });
  test("Google Workspace sums connected selected mailboxes", () => {
    expect(dailyCapacity({ provider: "gmail", emailit: null, available: { emailit: 0, gmail: 2 }, publicHttps: true,
      gmail: { googleConnected: true, selected: [{ email: "a@x.com", status: "connected", dailySendLimit: 40 }, { email: "b@x.com", status: "error", dailySendLimit: 40 }] } })).toBe(40);
  });
});

describe("testModeCheck", () => {
  test("blocks starting when ready recipients are outside the allowlist", () => {
    const mode = outboundTestMode({ NODE_ENV: "development", OUTBOUND_TEST_RECIPIENTS: "@agentsdr.com" });
    expect(testModeCheck(mode, ["a@agentsdr.com", "lead@fabrikam.test"])).toBeNull();
    expect(testModeCheck(mode, ["a@agentsdr.com", "ceo@customer.com"])?.message).toContain("1 ready recipient is outside");
    expect(testModeCheck(outboundTestMode({ NODE_ENV: "production" }), ["ceo@customer.com"])).toBeNull();
  });
});

describe("scheduleChecks", () => {
  const base = { eventStart: null, occasionDate: null };
  test("an event or occasion with no date cannot start", () => {
    expect(scheduleChecks({ ...base, campaignType: "event" }).map((c) => c.id)).toEqual(["schedule-date"]);
    expect(scheduleChecks({ ...base, campaignType: "occasion" })[0]?.fix).toEqual({ step: "setup", label: "Set the date" });
  });
  test("a dated campaign, a corporate one or a legacy one passes", () => {
    expect(scheduleChecks({ ...base, campaignType: "event", eventStart: "2027-01-20" })).toEqual([]);
    expect(scheduleChecks({ ...base, campaignType: "occasion", occasionDate: "2027-01-26" })).toEqual([]);
    expect(scheduleChecks({ ...base, campaignType: "corporate" })).toEqual([]);
    expect(scheduleChecks(null)).toEqual([]);
  });
});

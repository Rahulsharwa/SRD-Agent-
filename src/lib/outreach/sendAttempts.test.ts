import { describe, expect, test } from "bun:test";
import { payloadHash, providerAccountId, SAFE_RETRY_WINDOW_MS, safeRetryUntil, uncertainDecision, type UncertainFacts } from "./sendAttempts";

const payload = { from: "Rep@Example.com", to: ["Lead@Acme.com"], subject: "Hi", text: "Body", html: "<p>Body</p>", inReplyTo: null, references: null };

describe("payloadHash", () => {
  test("is stable across address case, missing optionals and key order", () => {
    const a = payloadHash(payload);
    const b = payloadHash({ references: [], text: "Body", subject: "Hi", to: [" lead@acme.com "], from: "rep@example.com", html: "<p>Body</p>", cc: [], bcc: [], threadId: null });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
  test("changes with any content", () => {
    const base = payloadHash(payload);
    expect(payloadHash({ ...payload, subject: "Hi!" })).not.toBe(base);
    expect(payloadHash({ ...payload, text: "Body." })).not.toBe(base);
    expect(payloadHash({ ...payload, html: null })).not.toBe(base);
    expect(payloadHash({ ...payload, to: ["other@acme.com"] })).not.toBe(base);
    expect(payloadHash({ ...payload, inReplyTo: "<x@y>" })).not.toBe(base);
  });
});

describe("providerAccountId", () => {
  test("Gmail is the mailbox; Emailit adds a key fingerprint, never the key", () => {
    expect(providerAccountId("gmail", "m1", "secret")).toBe("m1");
    const one = providerAccountId("emailit", "m1", "secret-key-1");
    expect(one.startsWith("m1:")).toBe(true);
    expect(one).not.toContain("secret");
    expect(providerAccountId("emailit", "m1", "secret-key-2")).not.toBe(one);
    expect(providerAccountId("emailit", "m1", "secret-key-1")).toBe(one);
  });
});

describe("uncertainDecision (plan §6)", () => {
  const now = new Date("2026-12-12T12:00:00Z");
  const facts = (over: Partial<UncertainFacts> = {}): UncertainFacts => ({
    match: false, searched: true, now, safeRetryUntil: safeRetryUntil(new Date(now.getTime() - 60_000)),
    permitted: true, sameAccount: true, idempotent: true, ...over,
  });

  test("a provider record settles it, whatever else is true", () => {
    expect(uncertainDecision(facts({ match: true, permitted: false, sameAccount: false }))).toBe("accept");
  });
  test("inside the window, permitted, same account, idempotent → replay", () => {
    expect(uncertainDecision(facts())).toBe("replay");
  });
  test("no longer permitted, another account, or no idempotency → a person decides", () => {
    expect(uncertainDecision(facts({ permitted: false }))).toBe("manual_review");
    expect(uncertainDecision(facts({ sameAccount: false }))).toBe("manual_review");
    expect(uncertainDecision(facts({ idempotent: false }))).toBe("manual_review");
  });
  test("history unreadable: wait inside the window, a person after it", () => {
    expect(uncertainDecision(facts({ searched: false, permitted: false }))).toBe("wait");
    const late = new Date(now.getTime() - SAFE_RETRY_WINDOW_MS - 1);
    expect(uncertainDecision(facts({ searched: false, safeRetryUntil: safeRetryUntil(late) }))).toBe("manual_review");
  });
  test("after the window it is never replayed", () => {
    const late = new Date(now.getTime() - SAFE_RETRY_WINDOW_MS);
    expect(uncertainDecision(facts({ safeRetryUntil: safeRetryUntil(late) }))).toBe("manual_review");
  });
});

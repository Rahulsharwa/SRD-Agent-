import { expect, test } from "bun:test";
import { canSendPersonalized, checkedText, currentDraft, draftFingerprint, updateDraftHistory, writtenDraftStatus } from "./policy";
import type { CampaignIntelligence, PersonalizedDraft } from "./types";

const strategy: CampaignIntelligence = {
  revision: 1, mode: "manual", brief: { objective: "Meet", audience: "Operations", positioning: "Reporting", claims: "None", instructions: "" },
  steps: [], approvedAt: "2026-12-03", approvedBy: "operator", history: [],
};
const draft: PersonalizedDraft = { id: "first", cacheKey: "key", step: 1, subject: "Operations reporting",
  body: "Would a reporting discussion be useful?", generatedAt: "2026-12-03", evidence: ["contact-role"],
  approvedAt: null, approvedBy: null };

test("manual execution requires both approvals and automatic execution still requires a strategy and current draft", () => {
  expect(canSendPersonalized(strategy, draft)).toBe(false);
  expect(canSendPersonalized(strategy, { ...draft, approvedAt: "2026-12-03" })).toBe(true);
  expect(canSendPersonalized({ ...strategy, mode: "automatic" }, draft)).toBe(true);
  expect(canSendPersonalized({ ...strategy, mode: "automatic", approvedAt: null }, draft)).toBe(false);
  expect(canSendPersonalized({ ...strategy, mode: "automatic" }, null)).toBe(false);
});

test("automatic mode sends only emails grounded in verified, cited research; the rest wait for review (D3)", () => {
  expect(writtenDraftStatus("automatic", true, 2)).toBe("ready");
  expect(writtenDraftStatus("automatic", false, 2)).toBe("needs_review");
  expect(writtenDraftStatus("automatic", true, 0)).toBe("needs_review");
  expect(writtenDraftStatus("manual", false, 0)).toBe("ready");
});

test("strategy, prompt, lead, and research changes invalidate the matching email version", () => {
  const input = { revision: 1, person: "person", step: 1, research: "first", prompt: 1 };
  const version = { ...draft, cacheKey: draftFingerprint(input) };
  expect(currentDraft([version], 1, draftFingerprint(input))).toEqual(version);
  for (const change of [{ revision: 2 }, { person: "other" }, { research: "new" }, { prompt: 2 }]) {
    expect(currentDraft([version], 1, draftFingerprint({ ...input, ...change }))).toBeNull();
  }
  expect(currentDraft([version], 2, version.cacheKey)).toBeNull();
});

test("an edit supersedes approval while retaining bounded per-step history", () => {
  const versions = Array.from({ length: 10 }, (_, index) => ({ ...draft, id: String(index), approvedAt: "2026-12-03" }));
  const other = { ...draft, id: "step-two", step: 2 };
  const next = updateDraftHistory([...versions, other], draft);
  expect(next.length).toBe(7);
  expect(currentDraft(next, 1, "key")?.approvedAt).toBeNull();
  expect(currentDraft(next, 2, "key")).toEqual(other);
});

test("draft text rejects unsafe render input and unresolved template syntax", () => {
  expect(checkedText({ subject: "Question", body: "Would a short chat be useful?" }).subject).toBe("Question");
  expect(() => checkedText({ subject: "Hello {{name}}", body: "Hello" })).toThrow();
  expect(() => checkedText({ subject: "Hello\nBcc:", body: "Hello" })).toThrow();
  expect(() => checkedText({ subject: "Hello", body: "See https://example.test/" })).toThrow();
});

test("sending never falls back: every missing or unusable draft holds the lead with a reason", async () => {
  const { sendDecision, nextAttemptAt, MAX_AUTOMATIC_ATTEMPTS } = await import("./policy");
  const base = { strategy, eligible: true, ready: true, draft: null, failures: 0, retryAt: null };
  expect(sendDecision({ ...base, eligible: false })).toBe("not_eligible");
  expect(sendDecision({ ...base, ready: false })).toBe("agents_not_ready");
  expect(sendDecision({ ...base, strategy: { ...strategy, approvedAt: null } })).toBe("agents_not_ready");
  expect(sendDecision(base)).toBe("awaiting_approval");
  expect(sendDecision({ ...base, draft })).toBe("awaiting_approval");
  expect(sendDecision({ ...base, draft: { ...draft, approvedAt: "2026-12-03" } })).toBeNull();
  const automatic = { ...base, strategy: { ...strategy, mode: "automatic" as const } };
  expect(sendDecision(automatic)).toBe("generate");
  expect(sendDecision({ ...automatic, draft })).toBeNull();
  const now = new Date("2026-12-03T10:00:00Z");
  expect(sendDecision({ ...automatic, failures: 1, retryAt: nextAttemptAt(1, now), now })).toBe("generation_failed");
  expect(sendDecision({ ...automatic, failures: 1, retryAt: nextAttemptAt(1, now), now: new Date("2026-12-03T10:02:00Z") })).toBe("generate");
  expect(sendDecision({ ...automatic, failures: MAX_AUTOMATIC_ATTEMPTS })).toBe("needs_review");
  expect(nextAttemptAt(MAX_AUTOMATIC_ATTEMPTS, now)).toBeNull();
  expect(nextAttemptAt(2, now)?.toISOString()).toBe("2026-12-03T10:05:00.000Z");
});

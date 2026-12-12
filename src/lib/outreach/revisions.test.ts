import { describe, expect, test } from "bun:test";
import { effectiveRevision, revisionDecision } from "./revisions";

describe("revisionDecision (plan §3.4)", () => {
  const fresh = { sequenceStatus: "pending" as const, currentStep: 0, unsettledSend: false };
  test("nothing sent: moves", () => expect(revisionDecision(fresh)).toBe("move"));
  test("mid-sequence: keeps", () => expect(revisionDecision({ ...fresh, sequenceStatus: "in_follow_up", currentStep: 1 })).toBe("keep"));
  test("a claimed, unsettled send: keeps", () => expect(revisionDecision({ ...fresh, unsettledSend: true })).toBe("keep"));
  test("replied, completed, failed: stopped", () => {
    expect(revisionDecision({ ...fresh, sequenceStatus: "reply_received" })).toBe("stopped");
    expect(revisionDecision({ ...fresh, sequenceStatus: "sequence_completed", currentStep: 3 })).toBe("stopped");
    expect(revisionDecision({ ...fresh, sequenceStatus: "failed" })).toBe("stopped");
  });
  test("suppressed or bounced: stays suppressed, even with nothing sent", () => {
    expect(revisionDecision({ ...fresh, sequenceStatus: "suppressed" })).toBe("suppressed");
    expect(revisionDecision({ ...fresh, sequenceStatus: "bounced", currentStep: 1 })).toBe("suppressed");
  });
});

describe("effectiveRevision", () => {
  test("a lead with nothing sent follows the current strategy", () => {
    expect(effectiveRevision({ campaignRevision: 1, currentStep: 0 }, 3)).toBe(3);
  });
  test("a lead mid-sequence keeps its revision", () => {
    expect(effectiveRevision({ campaignRevision: 1, currentStep: 2 }, 3)).toBe(1);
  });
  test("no recorded revision follows the current strategy", () => {
    expect(effectiveRevision({ campaignRevision: null, currentStep: 2 }, 3)).toBe(3);
  });
});

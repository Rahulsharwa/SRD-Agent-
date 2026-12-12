import { describe, expect, test } from "bun:test";
import { backoffMs, failureOutcome, isStaleWrite, reconcileOutcome, SYNC_MAX_ATTEMPTS } from "./outboxRules";

describe("backoffMs", () => {
  test("doubles from 2 s and caps at 5 min, with ±20% jitter", () => {
    expect(backoffMs(1, 0.5)).toBe(2_000);
    expect(backoffMs(2, 0.5)).toBe(4_000);
    expect(backoffMs(20, 0.5)).toBe(300_000);
    expect(backoffMs(1, 0)).toBe(1_600);
    expect(backoffMs(1, 1)).toBe(2_400);
  });
});

describe("failureOutcome", () => {
  test("a lost answer to a write is uncertain, never a blind retry", () => {
    expect(failureOutcome(null, 1, true)).toEqual({ status: "uncertain", code: "no_answer" });
    expect(failureOutcome(null, 1, false).status).toBe("retry_wait");
  });
  test("auth, permission and missing tables block; bad values dead-letter", () => {
    expect(failureOutcome(401, 1, true).status).toBe("blocked");
    expect(failureOutcome(403, 1, true).code).toBe("permission");
    expect(failureOutcome(404, 1, true).code).toBe("not_found");
    expect(failureOutcome(400, 1, true)).toEqual({ status: "dead_letter", code: "invalid_value" });
  });
  test("rate limits and server errors retry until the budget runs out, honouring Retry-After", () => {
    const limited = failureOutcome(429, 1, true, 30);
    expect(limited.status).toBe("retry_wait");
    expect(limited.retryInMs).toBeGreaterThanOrEqual(30_000);
    expect(failureOutcome(503, SYNC_MAX_ATTEMPTS, true)).toEqual({ status: "dead_letter", code: "server_error" });
  });
});

describe("reconcileOutcome", () => {
  test("the write landed", () => expect(reconcileOutcome(5, 5, 5)).toBe("synced"));
  test("it landed but AgentSDR has moved on", () => expect(reconcileOutcome(5, 5, 6)).toBe("pending"));
  test("it did not land", () => {
    expect(reconcileOutcome(null, 5, 5)).toBe("pending");
    expect(reconcileOutcome(4, 5, 5)).toBe("pending");
  });
  test("Baserow shows a version AgentSDR never wrote", () => expect(reconcileOutcome(9, 5, 6)).toBe("conflict"));
});

describe("isStaleWrite", () => {
  test("an older AgentSDR Version than we last wrote is stale", () => {
    expect(isStaleWrite(3, 5)).toBe(true);
    expect(isStaleWrite(5, 5)).toBe(false);
    expect(isStaleWrite(null, 5)).toBe(false);
    expect(isStaleWrite(3, 0)).toBe(false);
  });
});

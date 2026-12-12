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

import { incrementalSince, isDrift, reconcileDue } from "./reconcileRules";
import { admission, afterFailure, countsAgainstCircuit, syncLimits } from "./limits";

describe("reconcileDue", () => {
  const clock = { blockingMinutes: 5, otherMinutes: 15, fullHours: 24 };
  const now = new Date("2026-12-12T12:00:00Z");
  const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  test("never reconciled: a full pass first", () => {
    expect(reconcileDue(null, true, clock, now)).toBe("full");
    expect(reconcileDue({ cursorAt: null, lastIncrementalAt: null, lastFullAt: ago(1) }, true, clock, now)).toBe("full");
  });
  test("blocking tables on the short clock, others on the long one", () => {
    const cursor = { cursorAt: ago(6), lastIncrementalAt: ago(6), lastFullAt: ago(60) };
    expect(reconcileDue(cursor, true, clock, now)).toBe("incremental");
    expect(reconcileDue(cursor, false, clock, now)).toBeNull();
    expect(reconcileDue({ ...cursor, lastIncrementalAt: ago(16) }, false, clock, now)).toBe("incremental");
  });
  test("a full pass every N hours", () => expect(reconcileDue({ cursorAt: ago(1), lastIncrementalAt: ago(1), lastFullAt: ago(24 * 60) }, true, clock, now)).toBe("full"));
  test("the cursor overlaps by a minute; only changes count as drift", () => {
    expect(incrementalSince(now).getTime()).toBe(now.getTime() - 60_000);
    expect([isDrift("applied"), isDrift("ignored"), isDrift("restored"), isDrift("created")]).toEqual([false, false, true, true]);
  });
});

describe("limits and the circuit", () => {
  test("the lease always outlasts two request timeouts", () => {
    const limits = syncLimits({ baserowHttpTimeoutSeconds: 60, baserowLeaseSeconds: 30, baserowMaxAttempts: 10, baserowRetryMaxMinutes: 5, baserowCircuitFailures: 5, baserowCircuitCooldownSeconds: 30 });
    expect(limits.leaseMs).toBe(125_000);
    expect(syncLimits().leaseMs).toBe(60_000);
  });
  test("only availability failures count", () => {
    expect([null, 429, 500, 503].map(countsAgainstCircuit)).toEqual([true, true, true, true]);
    expect([200, 400, 401, 403, 404].map(countsAgainstCircuit)).toEqual([false, false, false, false, false]);
  });
  test("closed goes, cooling down waits, cooled down probes", () => {
    const now = new Date("2026-12-12T12:00:00Z");
    expect(admission("closed", null, now)).toBe("go");
    expect(admission("open", new Date(now.getTime() + 1000), now)).toBe("wait");
    expect(admission("open", new Date(now.getTime() - 1000), now)).toBe("probe");
    expect(admission("half_open", null, now)).toBe("probe");
  });
  test("opens at the threshold, and at once after a failed probe", () => {
    expect(afterFailure("closed", 3, 5)).toEqual({ failures: 4, open: false });
    expect(afterFailure("closed", 4, 5)).toEqual({ failures: 5, open: true });
    expect(afterFailure("half_open", 0, 5).open).toBe(true);
  });
  test("retries back off to the organization's maximum and stop at its budget", () => {
    expect(backoffMs(20, 0.5, 60_000)).toBe(60_000);
    expect(failureOutcome(503, 3, true, null, { maxAttempts: 3, backoffMaxMs: 60_000 }).status).toBe("dead_letter");
  });
});

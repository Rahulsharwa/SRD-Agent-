import type { BaserowOutboxStatus } from "../schema";

/**
 * Outbox rules, pure (plan §3.2 steps 5–8, §7).
 *
 * Defaults; each organization's Sending rules override them (limits.ts):
 * HTTP timeout 20 s under a 60 s lease, backoff 2 s doubling to 5 min with
 * jitter, a retry budget before `dead_letter`.
 */

export const SYNC_HTTP_TIMEOUT_MS = 20_000;
export const SYNC_LEASE_MS = 60_000;
export const SYNC_MAX_ATTEMPTS = 10;
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_MAX_MS = 5 * 60_000;

/** Delay before retry `attempt` (1-based), with up to 20% jitter. */
export function backoffMs(attempt: number, random = Math.random(), maxMs = BACKOFF_MAX_MS): number {
  const raw = Math.min(maxMs, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1));
  return Math.round(raw * (0.8 + 0.4 * random));
}

export type FailureOutcome = {
  status: BaserowOutboxStatus;
  code: string;
  /** Retry after this many ms (retry_wait only). */
  retryInMs?: number;
};

/**
 * What a failed request means for the row. `wrote`: the failing request may
 * have changed Baserow (a create or update), so a lost answer is `uncertain`,
 * never a blind retry. `status` null is "no answer" (timeout, network).
 */
export type RetryLimits = { maxAttempts: number; backoffMaxMs: number };
const DEFAULT_RETRY: RetryLimits = { maxAttempts: SYNC_MAX_ATTEMPTS, backoffMaxMs: BACKOFF_MAX_MS };

export function failureOutcome(status: number | null, attempt: number, wrote: boolean, retryAfterSeconds?: number | null, limits: RetryLimits = DEFAULT_RETRY): FailureOutcome {
  if (status === null) {
    if (wrote) return { status: "uncertain", code: "no_answer" };
    return retryOrDead(attempt, "no_answer", limits);
  }
  if (status === 401) return { status: "blocked", code: "auth_failed" };
  if (status === 403) return { status: "blocked", code: "permission" };
  if (status === 404) return { status: "blocked", code: "not_found" };
  if (status === 400 || status === 422) return { status: "dead_letter", code: "invalid_value" };
  if (status === 429 || status >= 500) {
    const outcome = retryOrDead(attempt, status === 429 ? "rate_limited" : "server_error", limits);
    if (outcome.status === "retry_wait" && retryAfterSeconds && retryAfterSeconds > 0) {
      outcome.retryInMs = Math.max(outcome.retryInMs ?? 0, Math.min(retryAfterSeconds * 1000, 15 * 60_000));
    }
    return outcome;
  }
  return { status: "dead_letter", code: `http_${status}` };
}

function retryOrDead(attempt: number, code: string, limits: RetryLimits): FailureOutcome {
  if (attempt >= limits.maxAttempts) return { status: "dead_letter", code };
  return { status: "retry_wait", code, retryInMs: backoffMs(attempt, Math.random(), limits.backoffMaxMs) };
}

/**
 * Reconciling an `uncertain` row (plan §3.2 step 6): compare the Baserow
 * row's `AgentSDR Version` with what the lost request carried.
 */
export function reconcileOutcome(remoteVersion: number | null, claimedVersion: number, desiredVersion: number): "synced" | "pending" | "conflict" {
  if (remoteVersion === null) return "pending";
  if (remoteVersion === claimedVersion) return desiredVersion > claimedVersion ? "pending" : "synced";
  if (remoteVersion < claimedVersion) return "pending";
  return remoteVersion > desiredVersion ? "conflict" : "pending";
}

/** A Baserow row carrying an older `AgentSDR Version` than we last wrote is a late, stale write: rewrite it (§3.2 step 7). */
export function isStaleWrite(remoteVersion: number | null, lastSyncedVersion: number): boolean {
  return lastSyncedVersion > 0 && remoteVersion !== null && remoteVersion < lastSyncedVersion;
}

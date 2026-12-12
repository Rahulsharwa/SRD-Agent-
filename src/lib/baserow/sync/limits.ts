/**
 * The sync's limits, pure (plan §7): which answers count against a quota
 * group's circuit, what a failure does to it, and the timings resolved from
 * the organization's Sending rules.
 */

export type SyncLimits = {
  httpTimeoutMs: number;
  /** Always above twice the request timeout, so a lease never runs out under an open request. */
  leaseMs: number;
  maxAttempts: number;
  backoffMaxMs: number;
  circuitFailures: number;
  circuitCooldownMs: number;
  /** How long a request waits for a free slot before giving its turn back. */
  slotWaitMs: number;
};

export type SyncRuleValues = {
  baserowHttpTimeoutSeconds: number;
  baserowLeaseSeconds: number;
  baserowMaxAttempts: number;
  baserowRetryMaxMinutes: number;
  baserowCircuitFailures: number;
  baserowCircuitCooldownSeconds: number;
};

export const DEFAULT_SYNC_RULES: SyncRuleValues = {
  baserowHttpTimeoutSeconds: 20, baserowLeaseSeconds: 60, baserowMaxAttempts: 10,
  baserowRetryMaxMinutes: 5, baserowCircuitFailures: 5, baserowCircuitCooldownSeconds: 30,
};

export function syncLimits(rules: SyncRuleValues = DEFAULT_SYNC_RULES): SyncLimits {
  const httpTimeoutMs = rules.baserowHttpTimeoutSeconds * 1000;
  return {
    httpTimeoutMs,
    leaseMs: Math.max(rules.baserowLeaseSeconds * 1000, 2 * httpTimeoutMs + 5_000),
    maxAttempts: rules.baserowMaxAttempts,
    backoffMaxMs: rules.baserowRetryMaxMinutes * 60_000,
    circuitFailures: rules.baserowCircuitFailures,
    circuitCooldownMs: rules.baserowCircuitCooldownSeconds * 1000,
    slotWaitMs: 5_000,
  };
}

/** Availability failures (no answer, rate limit, server error) count toward the circuit; a refusal about the request itself does not. */
export function countsAgainstCircuit(status: number | null): boolean {
  return status === null || status === 429 || status >= 500;
}

export type CircuitState = "closed" | "open" | "half_open";

export type CircuitAdmission = "go" | "probe" | "wait";

/**
 * Before a request: closed → go; open or half-open while cooling down →
 * wait; cooled down → one request probes (the caller flips the state
 * atomically, so only one wins).
 */
export function admission(state: CircuitState, cooldownUntil: Date | null, now: Date): CircuitAdmission {
  if (cooldownUntil && cooldownUntil > now) return "wait";
  return state === "closed" ? "go" : "probe";
}

/** After a failed request: the new failure count and whether the circuit opens. */
export function afterFailure(state: CircuitState, failures: number, threshold: number): { failures: number; open: boolean } {
  const next = failures + 1;
  return { failures: next, open: state === "half_open" || next >= threshold };
}

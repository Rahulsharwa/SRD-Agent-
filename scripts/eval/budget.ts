/**
 * The hard limit on one evaluation run: at most EVAL_MAX_CALLS model calls
 * and EVAL_MAX_USD of reported cost. Checked before every call, so a run
 * stops at its limit instead of noticing afterwards.
 */
export class EvalBudgetReached extends Error {}

export class EvalBudget {
  calls = 0;
  usd = 0;
  unpriced = 0;

  constructor(readonly maxCalls: number, readonly maxUsd: number) {
    if (!(maxCalls >= 1) || !(maxUsd > 0)) throw new Error("An evaluation needs a positive call and USD limit.");
  }

  /** Throws once the next call would go past either limit. */
  beforeCall() {
    if (this.calls >= this.maxCalls) throw new EvalBudgetReached(`EVAL_MAX_CALLS (${this.maxCalls}) reached`);
    if (this.usd >= this.maxUsd) throw new EvalBudgetReached(`EVAL_MAX_USD ($${this.maxUsd}) reached ($${this.usd.toFixed(4)} spent)`);
    this.calls += 1;
  }

  /** What the provider reported for the call; a call with no price is counted apart. */
  record(costUsd: unknown) {
    if (typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0) this.usd += costUsd;
    else this.unpriced += 1;
  }
}

/** A positive number from the environment, or the default. */
export function limitFromEnv(raw: string | undefined, fallback: number) {
  const value = Number(raw?.trim() || NaN);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

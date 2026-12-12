/**
 * Per-table suppression freshness (plan §5.1), pure. AgentSDR decides from
 * its own data, but a suppression added in Baserow reaches it only through
 * the sync. While the Leads & CRM tables that can carry a block (Leads, CRM
 * Pipeline, Suppressions) have not been reconciled recently, email waits.
 *
 * Before the Baserow sync exists (Phase 7) no table has been reconciled and
 * the state is `not_applicable`: nothing pauses.
 */

export const FRESHNESS_TABLE_KEYS = ["leads", "crm_pipeline", "suppressions"] as const;

export type FreshnessState = "not_applicable" | "fresh" | "warning" | "paused";

export type Freshness = {
  state: FreshnessState;
  /** The oldest reconciliation among the relevant tables, if any. */
  oldestReconciledAt: Date | null;
  /** Minutes since then. */
  ageMinutes: number | null;
  pause: boolean;
};

export function freshnessOf(
  reconciledAt: Array<Date | null>,
  rules: { warningMinutes: number; pauseMinutes: number },
  now: Date,
): Freshness {
  // A table never reconciled means the sync is not running for it yet.
  if (reconciledAt.length === 0 || reconciledAt.every((at) => at === null)) {
    return { state: "not_applicable", oldestReconciledAt: null, ageMinutes: null, pause: false };
  }
  // Once any table syncs, one that has not is as stale as it gets.
  if (reconciledAt.some((at) => at === null)) {
    return { state: "paused", oldestReconciledAt: null, ageMinutes: null, pause: true };
  }
  const oldest = new Date(Math.min(...reconciledAt.map((at) => (at as Date).getTime())));
  const ageMinutes = Math.max(0, (now.getTime() - oldest.getTime()) / 60_000);
  const state: FreshnessState = ageMinutes >= rules.pauseMinutes ? "paused" : ageMinutes >= rules.warningMinutes ? "warning" : "fresh";
  return { state, oldestReconciledAt: oldest, ageMinutes: Math.round(ageMinutes), pause: state === "paused" };
}

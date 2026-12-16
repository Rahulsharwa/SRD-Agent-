import type { ExecutionMonitor } from "@/lib/discovery/execution/monitor";
import { keywordTarget } from "@/lib/discovery/execution/keyword-target";

/** Plain-language view of a discovery run, shared by the run panel and the campaign list. Client-safe. */
export type BadgeColor = "gray" | "blue" | "orange" | "red" | "green";

const statusView: Record<string, { label: string; color: BadgeColor }> = {
  queued: { label: "Starting", color: "blue" },
  running: { label: "Running", color: "blue" },
  reconciling: { label: "Checking results", color: "blue" },
  cancelling: { label: "Stopping", color: "orange" },
  paused: { label: "Paused", color: "orange" },
  failed: { label: "Needs attention", color: "red" },
  completed: { label: "Completed", color: "green" },
  cancelled: { label: "Cancelled", color: "gray" },
};

export function runStatus(status: string | null | undefined) {
  return status ? statusView[status] ?? { label: status.replaceAll("_", " "), color: "gray" as const } : { label: "Not run yet", color: "gray" as const };
}

export const isMoving = (status?: string) => status === "queued" || status === "running" || status === "reconciling" || status === "cancelling";

const batchView: Record<string, { label: string; color: BadgeColor }> = {
  queued: { label: "Waiting", color: "gray" },
  reserved: { label: "Searching", color: "blue" },
  in_flight: { label: "Searching", color: "blue" },
  reconciling: { label: "Checking", color: "blue" },
  completed: { label: "Done", color: "green" },
  failed: { label: "Failed", color: "red" },
  cancelled: { label: "Cancelled", color: "gray" },
};
export const batchStatus = (status: string) => batchView[status] ?? { label: status.replaceAll("_", " "), color: "gray" as const };

/** Why a keyword stopped, in words. */
const stopReasons: Record<string, string> = {
  actor_exhausted: "no more results",
  empty_page_retry: "searching an empty page again",
  page_limit: "searched 3× the pages; most results were people already found",
  target_reached: "target reached",
  profile_limit: "profile limit reached",
  exhaustion_unconfirmed: "results ended on duplicates",
  ambiguous: "needs identity review",
  insufficient: "needs identity review",
  cost_above_reservation: "cost above estimate",
  outcome_unknown: "waiting on provider",
};
/** New profiles a keyword is after (pages × 10, or the lower per-keyword cap); null for non-keyword batches. */
export const batchTarget = (batch: { max_pages: number | null; profile_cap: number | null }) =>
  batch.max_pages ? keywordTarget(batch.max_pages, batch.profile_cap) : null;
export const stopReason = (disposition: string | null) => disposition ? stopReasons[disposition] ?? disposition.replaceAll("_", " ") : null;

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 });
export const money = (micros: string | number | null | undefined) => micros === null || micros === undefined ? "—" : usd.format(Number(micros) / 1_000_000);

export function runSummary(view: ExecutionMonitor) {
  const keywords = view.batches.length;
  const done = view.batches.filter((batch) => batch.status === "completed" || batch.status === "cancelled").length;
  const pages = view.batches.reduce((sum, batch) => sum + batch.pages, 0);
  const saved = view.batches.reduce((sum, batch) => sum + batch.saved, 0);
  const duplicates = view.batches.reduce((sum, batch) => sum + batch.duplicates, 0);
  const current = view.batches.find((batch) => batch.status !== "completed" && batch.status !== "cancelled" && batch.status !== "queued")
    ?? view.batches.find((batch) => batch.status === "queued");
  return { keywords, done, pages, saved: Math.max(saved, view.keywordProfiles.length), duplicates, current, spent: view.budget.settled };
}

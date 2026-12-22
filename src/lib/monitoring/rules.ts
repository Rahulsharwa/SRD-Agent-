import { formatBudgetAmount, spendLevel } from "@/lib/api-usage/budget-config";
import type { MonitoringStatus } from "./schema";

/**
 * The §9 checks' thresholds (docs/baserow-cloud/plan.md), pure. Initial
 * values, to be tuned after load testing. Each takes a measurement and says
 * how bad it is; checks.server.ts measures and stores.
 */

export type CheckResult = { status: MonitoringStatus; value: number | null; message: string; detail?: Record<string, unknown> };

export const CHECKS = {
  stuckSend: { key: "email.stuck_send", label: "Oldest send in progress", minutes: 5 },
  uncertainEmails: { key: "email.uncertain", label: "Uncertain emails", minutes: 30 },
  duplicateSend: { key: "email.duplicate_send", label: "Duplicate sends" },
  deadLetters: { key: "jobs.dead_letter", label: "Dead letters (sync and events)" },
  heartbeat: { key: "worker.heartbeat", label: "Background workers", minutes: 2 },
  freshness: { key: "suppression.freshness", label: "Baserow suppression freshness" },
  backlog: { key: "baserow.backlog", label: "Baserow sync backlog", rows: 10_000, hours: 24 },
  connections: { key: "database.connections", label: "Database connections", percent: 80 },
  storage: { key: "database.storage", label: "Database storage", percent: 80 },
  walArchive: { key: "database.wal_archive", label: "WAL archive" },
  backup: { key: "database.backup", label: "Database backup", warnHours: 26, criticalHours: 50 },
  restoreDrill: { key: "database.restore_drill", label: "Restore drill", days: 8 },
  credentials: { key: "credentials.failed", label: "Provider credentials" },
  rowLimit: { key: "baserow.row_limit", label: "Baserow rows", percent: 90 },
  spendBudget: { key: "spend.budget", label: "API usage budgets" },
  platformCap: { key: "spend.platform_cap", label: "Platform AI spending cap" },
} as const;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The oldest provider call still open (started, never finished). */
export function stuckSend(oldestMinutes: number | null): CheckResult {
  if (oldestMinutes === null || oldestMinutes <= CHECKS.stuckSend.minutes) return { status: "ok", value: oldestMinutes, message: "No send is stuck." };
  return { status: "critical", value: oldestMinutes, message: `A send has been in progress for ${Math.round(oldestMinutes)} minutes.` };
}

export function uncertainEmails(staleUncertain: number, manualReview: number): CheckResult {
  if (staleUncertain > 0) return { status: "critical", value: staleUncertain, message: `${plural(staleUncertain, "email")} uncertain for over ${CHECKS.uncertainEmails.minutes} minutes.`, detail: { manualReview } };
  if (manualReview > 0) return { status: "warning", value: manualReview, message: `${plural(manualReview, "email")} waiting for a person to say whether it was sent.`, detail: { manualReview } };
  return { status: "ok", value: 0, message: "No uncertain email." };
}

export function duplicateSend(duplicates: number): CheckResult {
  return duplicates > 0
    ? { status: "critical", value: duplicates, message: `${plural(duplicates, "email")} may have been sent twice.` }
    : { status: "ok", value: 0, message: "No duplicate send." };
}

export function deadLetters(syncDead: number, eventsFailed: number): CheckResult {
  const total = syncDead + eventsFailed;
  return total > 0
    ? { status: "warning", value: total, message: `${plural(syncDead, "sync row")} and ${plural(eventsFailed, "event")} gave up after retries.`, detail: { syncDead, eventsFailed } }
    : { status: "ok", value: 0, message: "No dead letter." };
}

/** Each loop seen in the last day, and minutes since its newest beat on any instance. */
export function heartbeat(workers: { worker: string; minutes: number }[]): CheckResult {
  if (!workers.length) return { status: "unknown", value: null, message: "No background worker has reported yet." };
  const missing = workers.filter((w) => w.minutes > CHECKS.heartbeat.minutes);
  return missing.length
    ? { status: "critical", value: missing.length, message: `Not running: ${missing.map((w) => `${w.worker} (${Math.round(w.minutes)} min)`).join(", ")}.`, detail: { missing: missing.map((w) => w.worker) } }
    : { status: "ok", value: 0, message: `${plural(workers.length, "worker")} running.` };
}

export function freshness(state: "not_applicable" | "fresh" | "warning" | "paused", ageMinutes: number | null): CheckResult {
  if (state === "paused") return { status: "critical", value: ageMinutes, message: ageMinutes === null ? "A Baserow table that can block a person has not been read yet: email is paused." : `Baserow suppressions are ${ageMinutes} minutes old: email is paused.` };
  if (state === "warning") return { status: "warning", value: ageMinutes, message: `Baserow suppressions are ${ageMinutes} minutes old.` };
  return { status: "ok", value: ageMinutes, message: state === "not_applicable" ? "Baserow sync is off." : "Baserow suppressions are current." };
}

export function backlog(open: number, oldestHours: number | null, circuitOpen: number): CheckResult {
  const detail = { open, oldestHours, circuitOpen };
  if (open > CHECKS.backlog.rows || (oldestHours ?? 0) > CHECKS.backlog.hours) {
    return { status: "warning", value: open, message: `${plural(open, "row")} waiting to sync${oldestHours ? `, the oldest for ${Math.round(oldestHours)} h` : ""}.`, detail };
  }
  if (circuitOpen > 0) return { status: "warning", value: open, message: "Baserow is paused after repeated failures.", detail };
  return { status: "ok", value: open, message: open ? `${plural(open, "row")} waiting to sync.` : "Nothing waiting to sync.", detail };
}

export function percentUsed(label: string, used: number | null, limit: number | null, threshold: number): CheckResult {
  if (used === null || !limit) return { status: "unknown", value: null, message: `${label}: no limit known.` };
  const percent = Math.round((used / limit) * 1000) / 10;
  return { status: percent > threshold ? "warning" : "ok", value: percent, message: `${label}: ${percent}% used (${used} of ${limit}).`, detail: { used, limit } };
}

export function walArchive(input: { mode: string | null; lastArchivedAt: Date | null; lastFailedAt: Date | null; failedCount: number }): CheckResult {
  if (!input.mode || input.mode === "off") return { status: "unknown", value: null, message: "WAL archiving is off on this database server; backups are not checked here." };
  if (input.lastFailedAt && (!input.lastArchivedAt || input.lastFailedAt > input.lastArchivedAt)) {
    return { status: "critical", value: input.failedCount, message: "The last WAL archive attempt failed." };
  }
  return { status: "ok", value: input.failedCount, message: "WAL archiving is working." };
}

type Recorded = { ok: boolean; finishedAt: Date } | null;

const hoursBetween = (from: Date, to: Date) => Math.round(((to.getTime() - from.getTime()) / 3_600_000) * 10) / 10;

/**
 * The newest good backup and the newest attempt (database_backups, written
 * by the database server's pgBackRest scripts). Nothing recorded means this
 * install does not use them: unknown, not an alarm.
 */
export function backup(lastGood: Recorded, lastAttempt: Recorded, now: Date): CheckResult {
  if (!lastAttempt) return { status: "unknown", value: null, message: "No backup has been recorded here (the OCI database server records each pgBackRest backup; docs/deploy-oci.md §8)." };
  if (!lastGood) return { status: "critical", value: null, message: "No backup has succeeded yet." };
  const hours = hoursBetween(lastGood.finishedAt, now);
  if (!lastAttempt.ok && lastAttempt.finishedAt > lastGood.finishedAt) {
    return { status: "critical", value: hours, message: `The last backup failed; the newest good one is ${hours} h old.` };
  }
  if (hours > CHECKS.backup.criticalHours) return { status: "critical", value: hours, message: `The newest backup is ${hours} h old.` };
  if (hours > CHECKS.backup.warnHours) return { status: "warning", value: hours, message: `The newest backup is ${hours} h old.` };
  return { status: "ok", value: hours, message: `The newest backup is ${hours} h old.` };
}

/** The newest restore drill (backup.yml, weekly): it must have passed, within CHECKS.restoreDrill.days. */
export function restoreDrill(last: Recorded, now: Date): CheckResult {
  if (!last) return { status: "unknown", value: null, message: "No restore drill has been recorded here (backup.yml runs one weekly on OCI)." };
  const days = Math.round((hoursBetween(last.finishedAt, now) / 24) * 10) / 10;
  if (!last.ok) return { status: "critical", value: days, message: "The last restore drill failed: the backups may not restore." };
  if (days > CHECKS.restoreDrill.days) return { status: "warning", value: days, message: `The last restore drill was ${days} days ago.` };
  return { status: "ok", value: days, message: `The last restore drill passed ${days} days ago.` };
}

export function credentials(failed: string[]): CheckResult {
  return failed.length
    ? { status: "critical", value: failed.length, message: `Sign-in failing: ${failed.join(", ")}.`, detail: { failed } }
    : { status: "ok", value: 0, message: "Every provider sign-in works." };
}

/** Workspaces with a known Baserow row limit (plan §7): warn from 90%, critical once new rows are being held back. */
export function rowLimit(workspaces: { name: string; used: number; limit: number }[]): CheckResult {
  const fullest = [...workspaces].sort((a, b) => b.used / b.limit - a.used / a.limit)[0];
  if (!fullest) return { status: "ok", value: null, message: "No Baserow row limit is set." };
  const percent = Math.round((fullest.used / fullest.limit) * 1000) / 10;
  const detail = { workspaces };
  if (fullest.used >= fullest.limit) return { status: "critical", value: percent, message: `${fullest.name} is at its Baserow row limit (${fullest.used} of ${fullest.limit}); new rows are waiting.`, detail };
  if (percent >= CHECKS.rowLimit.percent) return { status: "warning", value: percent, message: `${fullest.name} has used ${percent}% of its Baserow rows (${fullest.used} of ${fullest.limit}).`, detail };
  return { status: "ok", value: percent, message: `Baserow rows: ${percent}% used at most.`, detail };
}

const usd = (n: number) => `$${n.toFixed(2)}`;

/**
 * An organization's API usage budgets (API Usage page): a warning from 80% of
 * a limit, critical once one is reached. A reached rule that pauses calls says
 * so; a resumed approval budget only warns.
 */
export function spendBudget(budgets: { name: string; spent: number; limit: number; refuses: boolean; resumed: boolean; unit?: "usd" | "credits" }[]): CheckResult {
  const rated = budgets.map((b) => ({ ...b, level: spendLevel(b.spent, b.limit), percent: Math.round((b.spent / b.limit) * 1000) / 10 }))
    .sort((a, b) => b.percent - a.percent);
  const amount = (b: (typeof rated)[number], value: number) => formatBudgetAmount(value, b.unit ?? "usd");
  const detail = { budgets: rated.map(({ name, spent, limit, level, unit }) => ({ name, spent, limit, level, unit: unit ?? "usd" })) };
  const reached = rated.filter((b) => b.level === "reached" && !b.resumed);
  if (reached.length) {
    const paused = reached.filter((b) => b.refuses).length;
    return { status: "critical", value: reached[0].percent, detail,
      message: `${reached.map((b) => `${b.name} reached (${amount(b, b.spent)} of ${amount(b, b.limit)})`).join("; ")}${paused ? ": calls it covers are refused." : "."}` };
  }
  const near = rated.filter((b) => b.level !== "ok");
  if (near.length) return { status: "warning", value: near[0].percent, detail, message: near.map((b) => `${b.name}: ${b.percent}% used (${amount(b, b.spent)} of ${amount(b, b.limit)})`).join("; ") + "." };
  return { status: "ok", value: rated[0]?.percent ?? 0, detail, message: rated.length ? "Every budget is under 80%." : "No budget is set." };
}

/** PLATFORM_MONTHLY_AI_CAP_USD against model spend this month across every organization. */
export function platformCap(spent: number, cap: number | null): CheckResult {
  if (cap === null) return { status: "unknown", value: null, message: `Model spend this month: ${usd(spent)}. No platform cap is set (PLATFORM_MONTHLY_AI_CAP_USD).` };
  const percent = Math.round((spent / cap) * 1000) / 10;
  const level = spendLevel(spent, cap);
  if (level === "reached") return { status: "critical", value: percent, message: `Model spend this month is ${usd(spent)}, at the platform cap of ${usd(cap)}: every AI call is refused.` };
  return { status: level === "warning" ? "warning" : "ok", value: percent, message: `Model spend this month: ${usd(spent)} of the ${usd(cap)} cap (${percent}%).` };
}

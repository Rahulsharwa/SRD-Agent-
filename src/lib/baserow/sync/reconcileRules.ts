/**
 * When a synced table is compared with Baserow again (plan §3.2, §7), pure.
 * Tables that can block a person (Leads, Suppressions) are re-read on the
 * short clock (default 5 min), the rest on the long one (15 min); every
 * table gets a full comparison every N hours (24). A table never reconciled,
 * or whose last incremental pass could not finish, gets a full one.
 */

export type ReconcileClock = { blockingMinutes: number; otherMinutes: number; fullHours: number };
export type ReconcileCursor = { cursorAt: Date | null; lastIncrementalAt: Date | null; lastFullAt: Date | null };

export function reconcileDue(cursor: ReconcileCursor | null, blocking: boolean, clock: ReconcileClock, now: Date): "full" | "incremental" | null {
  if (!cursor?.lastFullAt || !cursor.cursorAt) return "full";
  if (now.getTime() - cursor.lastFullAt.getTime() >= clock.fullHours * 3_600_000) return "full";
  const every = (blocking ? clock.blockingMinutes : clock.otherMinutes) * 60_000;
  const last = cursor.lastIncrementalAt ?? cursor.lastFullAt;
  return now.getTime() - last.getTime() >= every ? "incremental" : null;
}

/** Rows changed since this are re-read: the cursor less an overlap, so a row saved in the same second is not missed. */
export const CURSOR_OVERLAP_MS = 60_000;
export function incrementalSince(cursorAt: Date): Date {
  return new Date(cursorAt.getTime() - CURSOR_OVERLAP_MS);
}

/** What counts as drift: anything the comparison had to change, create, flag or delete. */
export function isDrift(outcome: string): boolean {
  return outcome !== "applied" && outcome !== "ignored";
}

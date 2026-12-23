/**
 * In-process loop for the Baserow sync (plan §3.2), started from
 * instrumentation.ts in production only — a dev server shares the database
 * and must not write to the customer's Baserow — unless BASEROW_SYNC_LOCAL=true
 * and DATABASE_URL is a local database. Each tick drains Baserow's
 * webhook events, then the outbox, then reconciles tables that are due. Only workspaces an admin switched on take
 * part; PAUSE_BASEROW_SYNC stops both. Overlapping ticks are skipped.
 */
import { isMigrationControlPaused } from "@/lib/migration/controls";
import { safeMessage } from "@/lib/social/redact";
import { runBaserowSyncTick } from "./engine.server";
import { drainBaserowEvents } from "./inbox.server";
import { runBaserowReconcile } from "./reconcile.server";
import { beat } from "@/lib/monitoring/heartbeat";
import { unlessShuttingDown } from "@/lib/runtime/shutdown";

const TICK_INTERVAL_MS = Number(process.env.BASEROW_SYNC_TICK_INTERVAL_MS ?? 15_000);

let started = false;
let running = false;

/** One tick: Baserow's events first (so its changes are known before ours are written), the outbox, then any table due a reconcile. */
export type BaserowSyncPass =
  | { paused: true }
  | { paused: false; inbox: Awaited<ReturnType<typeof drainBaserowEvents>>; outbox: Awaited<ReturnType<typeof runBaserowSyncTick>>; reconcile: Awaited<ReturnType<typeof runBaserowReconcile>> };

export async function runBaserowSyncPass(): Promise<BaserowSyncPass> {
  if (isMigrationControlPaused("baserowSync")) return { paused: true };
  const inbox = await drainBaserowEvents();
  const outbox = await runBaserowSyncTick();
  // After the outbox, so the uncertain rows it settles are not re-read as drift.
  const reconcile = await runBaserowReconcile();
  return { paused: false, inbox, outbox, reconcile };
}

async function safeTick() {
  if (running) return;
  running = true;
  try {
    const result = await runBaserowSyncPass();
    if (!result.paused && (result.inbox.failed || result.outbox.failed || result.reconcile.failed)) console.warn("[baserow/sync] tick:", result);
  } catch (error) {
    console.error(`[baserow/sync] tick threw: ${safeMessage(error)}`);
  } finally {
    running = false;
    beat("baserow-sync");
  }
}

/** Idempotent: only the first call starts the loop. */
export function startBaserowSyncLoop() {
  if (started) return;
  started = true;
  const interval = Number.isFinite(TICK_INTERVAL_MS) && TICK_INTERVAL_MS >= 1000 ? TICK_INTERVAL_MS : 15_000;
  setInterval(() => void unlessShuttingDown(safeTick), interval);
  setTimeout(() => void unlessShuttingDown(safeTick), 11_000);
}

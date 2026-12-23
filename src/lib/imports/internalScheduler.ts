/**
 * In-process loop for background imports (plan §3.6). Chunks are claimed
 * with SKIP LOCKED under a lease, so overlapping instances and dev servers
 * are safe (like the grid worker); it writes only to this app's database.
 * PAUSE_IMPORTS=true stops it. Overlapping ticks are skipped.
 */
import { beat } from "@/lib/monitoring/heartbeat";
import { safeMessage } from "@/lib/social/redact";
import { runImportTick } from "./worker.server";
import { unlessShuttingDown } from "@/lib/runtime/shutdown";

const TICK_INTERVAL_MS = Number(process.env.IMPORT_TICK_INTERVAL_MS ?? 2_000);

let started = false;
let running = false;

async function safeTick() {
  if (running || process.env.PAUSE_IMPORTS === "true") return;
  running = true;
  try {
    const result = await runImportTick();
    if (result.failed) console.warn("[imports] tick:", result);
  } catch (error) {
    console.error(`[imports] tick threw: ${safeMessage(error)}`);
  } finally {
    running = false;
    beat("imports");
  }
}

/** Idempotent: only the first call starts the loop. */
export function startImportWorker() {
  if (started) return;
  started = true;
  const interval = Number.isFinite(TICK_INTERVAL_MS) && TICK_INTERVAL_MS >= 500 ? TICK_INTERVAL_MS : 2_000;
  setInterval(() => void unlessShuttingDown(safeTick), interval).unref?.();
  setTimeout(() => void unlessShuttingDown(safeTick), 4_000).unref?.();
}

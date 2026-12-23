import { isShuttingDown, markShuttingDown } from "./lifecycle";

/**
 * Graceful shutdown for the in-process background loops (docs/deploy-oci.md).
 *
 * On SIGTERM (`docker stop`, a deploy) this process stops taking new work at
 * once — every loop's next tick is skipped and readiness answers 503 — and
 * waits for the work already running to finish, up to SHUTDOWN_GRACE_MS
 * (default 45 s, under compose's 60 s stop_grace_period). Anything still
 * running then is left to the leases it holds: queue rows and send claims
 * are retaken by another instance, and a send cut off mid-call stays
 * `uncertain` for the reconciler, never re-sent blind.
 *
 * Next's standalone server exits on SIGTERM immediately unless
 * NEXT_MANUAL_SIG_HANDLE is set (the Dockerfile sets it); without it this
 * handler is not installed and Next's own behaviour stands.
 */

type Shutdown = { inFlight: number; installed: boolean };
const KEY = Symbol.for("agentsdr.shutdown");
const holder = globalThis as unknown as Record<symbol, Shutdown | undefined>;
const state: Shutdown = (holder[KEY] ??= { inFlight: 0, installed: false });

/** Runs `fn`, counting it as in-flight work the shutdown waits for. */
export async function track<T>(fn: () => Promise<T>): Promise<T> {
  state.inFlight += 1;
  try {
    return await fn();
  } finally {
    state.inFlight -= 1;
  }
}

/** A loop's tick: skipped once shutdown has begun, otherwise tracked. */
export async function unlessShuttingDown(fn: () => Promise<unknown>): Promise<void> {
  if (isShuttingDown()) return;
  await track(fn);
}

export function inFlightWork(): number {
  return state.inFlight;
}

/** Resolves when no tracked work is running, or after `graceMs`; true when it drained in time. */
export async function waitForIdle(graceMs: number, pollMs = 250): Promise<boolean> {
  const deadline = Date.now() + graceMs;
  while (state.inFlight > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, pollMs));
  return state.inFlight === 0;
}

export function installShutdownHandler(): void {
  if (state.installed || process.env.NEXT_MANUAL_SIG_HANDLE !== "true") return;
  state.installed = true;
  const graceMs = Number(process.env.SHUTDOWN_GRACE_MS ?? 45_000);
  const onSignal = (signal: NodeJS.Signals) => {
    if (isShuttingDown()) return;
    markShuttingDown();
    console.log(`[shutdown] ${signal}: no new background work; waiting up to ${graceMs / 1000}s for ${state.inFlight} running task(s)`);
    void waitForIdle(graceMs).then((drained) => {
      console.log(drained ? "[shutdown] background work finished; exiting" : `[shutdown] ${state.inFlight} task(s) still running after the grace period; their leases are retaken elsewhere`);
      process.exit(signal === "SIGINT" ? 130 : 143);
    });
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
}

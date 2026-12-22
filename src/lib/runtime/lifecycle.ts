/**
 * This process's lifecycle, as the health checks see it (docs/deploy-oci.md):
 * whether the background loops have started, and whether it is shutting
 * down. In-process state only — each instance answers for itself, which is
 * what a load balancer's readiness probe asks.
 */

type Lifecycle = { workersStarted: boolean; workersExpected: boolean; shuttingDown: boolean; startedAt: number };

// On globalThis, not module scope: Next.js bundles instrumentation.ts and the
// route handlers separately, so a module-level object could exist twice.
const KEY = Symbol.for("agentsdr.lifecycle");
const holder = globalThis as unknown as Record<symbol, Lifecycle | undefined>;
const state: Lifecycle = (holder[KEY] ??= { workersStarted: false, workersExpected: false, shuttingDown: false, startedAt: Date.now() });

/** instrumentation.ts calls this once it has started (or deliberately skipped) the loops. */
export function markWorkersStarted(expected: boolean): void {
  state.workersExpected = expected;
  state.workersStarted = true;
}

/** Set when SIGTERM arrives: readiness answers 503 from then on, so the load balancer drains this instance. */
export function markShuttingDown(): void {
  state.shuttingDown = true;
}

export function isShuttingDown(): boolean {
  return state.shuttingDown;
}

export function lifecycle(): Readonly<Lifecycle> {
  return { ...state };
}

export type ReadinessInput = {
  database: { ok: true; ms: number } | { ok: false; reason: string };
  /** Migrations this build ships that the database has not recorded (scripts/db/migrate.ts). */
  pendingMigrations: string[] | null;
  workersStarted: boolean;
  shuttingDown: boolean;
};

export type Readiness = { ready: boolean; checks: Record<string, { ok: boolean; detail?: string }> };

/** Pure: whether this instance should receive traffic, and why not. Never carries organization data. */
export function readiness(input: ReadinessInput): Readiness {
  const checks: Readiness["checks"] = {
    database: input.database.ok ? { ok: true, detail: `${input.database.ms} ms` } : { ok: false, detail: input.database.reason },
    schema: input.pendingMigrations === null ? { ok: false, detail: "unknown" }
      : input.pendingMigrations.length ? { ok: false, detail: `pending: ${input.pendingMigrations.join(", ")}` } : { ok: true },
    workers: input.workersStarted ? { ok: true } : { ok: false, detail: "starting" },
    shutdown: input.shuttingDown ? { ok: false, detail: "shutting down" } : { ok: true },
  };
  return { ready: Object.values(checks).every((check) => check.ok), checks };
}

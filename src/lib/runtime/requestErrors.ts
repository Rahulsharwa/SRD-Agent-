/**
 * Server errors in this process (instrumentation.ts `onRequestError`): one
 * structured JSON line each for OCI Logging, and a count of the recent ones
 * for /api/metrics (docs/deploy-oci.md §9). The line names the route
 * template, never the URL, and never the error's message, which can carry a
 * person's data; Next.js logs the full error beside it.
 */

const WINDOW_MS = 15 * 60_000;

type State = { times: number[]; total: number };
// On globalThis: instrumentation.ts and the route handlers are bundled separately.
const KEY = Symbol.for("agentsdr.requestErrors");
const holder = globalThis as unknown as Record<symbol, State | undefined>;
const state: State = (holder[KEY] ??= { times: [], total: 0 });

export type RequestErrorInfo = {
  error: unknown;
  method?: string;
  routePath?: string;
  routeType?: string;
  routerKind?: string;
};

/** The JSON line written for one error (pure, for tests). */
export function requestErrorLine(info: RequestErrorInfo, now: Date, commit = process.env.GIT_COMMIT ?? null): string {
  const error = info.error as { name?: unknown; digest?: unknown } | null;
  return JSON.stringify({
    level: "error",
    event: "request_error",
    time: now.toISOString(),
    method: info.method ?? null,
    route: info.routePath ?? null,
    routeType: info.routeType ?? null,
    router: info.routerKind ?? null,
    errorName: typeof error?.name === "string" ? error.name : "Error",
    digest: typeof error?.digest === "string" ? error.digest : null,
    commit,
  });
}

export function recordRequestError(info: RequestErrorInfo, now = new Date()): void {
  state.total += 1;
  state.times.push(now.getTime());
  const cutoff = now.getTime() - WINDOW_MS;
  while (state.times.length && state.times[0] < cutoff) state.times.shift();
  console.error(requestErrorLine(info, now));
}

/** Errors in the last `minutes` (at most 15) and since the process started. */
export function requestErrorCounts(minutes = 5, now = Date.now()): { recent: number; total: number } {
  const cutoff = now - Math.min(minutes, 15) * 60_000;
  return { recent: state.times.filter((t) => t >= cutoff).length, total: state.total };
}

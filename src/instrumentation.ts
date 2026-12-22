// Next.js calls register() exactly once when the server process boots.
// Starts the background loops: the outreach send tick (safe on several
// instances, see its internalScheduler.ts) and the scheduled jobs
// (src/lib/scheduler/internalScheduler.ts: each organization's daily rollover
// at its own new-day time, history pruning). Those run on fixed clock slots claimed in the database,
// so restarts do not shift them and overlapping instances run each slot once.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return; // skip edge runtime invocations

  // Readiness (/api/health/ready) waits for this process to say its loops
  // have started, or that it deliberately runs none.
  const { markWorkersStarted } = await import("./lib/runtime/lifecycle");
  // SIGTERM: stop taking background work, let running work finish, then exit
  // (src/lib/runtime/shutdown.ts; needs NEXT_MANUAL_SIG_HANDLE=true).
  const { installShutdownHandler } = await import("./lib/runtime/shutdown");
  installShutdownHandler();

  // The public demo is read-only fictional data: nothing may send, sync,
  // enrich or call a model, so none of the loops below start
  // (src/lib/demo/mode.ts). Only its clock runs, keeping the data current.
  const { isDemoMode } = await import("./lib/demo/mode");
  if (isDemoMode()) {
    const { startDemoClock } = await import("./lib/demo/clock");
    startDemoClock();
    markWorkersStarted(false);
    return;
  }

  // On serverless (Vercel functions) or with BACKGROUND_WORKERS=false, none
  // of the loops below start: every function instance would run its own
  // copy and send twice. A worker container or the background-pass cron runs
  // them instead (src/lib/runtime/backgroundWork.ts, docs/deploy-vercel.md). CRM job
  // handlers are still registered: registration only maps job kinds to code.
  const { backgroundWorkersEnabled } = await import("./lib/runtime/backgroundWork");
  if (!backgroundWorkersEnabled()) {
    const { registerDefaultCrmJobHandlers } = await import("./lib/crm/handlers");
    registerDefaultCrmJobHandlers();
    markWorkersStarted(false);
    return;
  }

  // The recovery hold after a database restore (src/lib/recovery/hold.server.ts)
  // is read before any loop starts, so a restored database never sends from
  // its first tick; it is re-read every 15 s.
  const { startRecoveryHoldWatch } = await import("./lib/recovery/hold.server");
  await startRecoveryHoldWatch();

  // Outreach runs in production only, so a dev server never sends a real
  // campaign by accident. Several instances are safe: the database claims
  // every send (src/lib/outreach/internalScheduler.ts).
  if (process.env.NODE_ENV === "production") {
    const { startInternalOutreachScheduler } = await import("./lib/outreach/internalScheduler");
    startInternalOutreachScheduler();
    const { startBaserowSyncLoop } = await import("./lib/baserow/sync/internalScheduler");
    startBaserowSyncLoop();
  } else if (process.env.BASEROW_SYNC_LOCAL === "true" && /@(127\.0\.0\.1|localhost)[:/]/.test(process.env.DATABASE_URL ?? "")) {
    // Opt-in for a dev server on its own local database, whose Baserow
    // workspaces nobody else writes to. Outbox rows are claimed with leases,
    // so a second hot-reload loop cannot push one twice.
    const { startBaserowSyncLoop } = await import("./lib/baserow/sync/internalScheduler");
    startBaserowSyncLoop();
    console.log("[baserow/sync] running on this local server (BASEROW_SYNC_LOCAL=true)");
  }

  // Scheduled jobs; INTERNAL_SCHEDULER=false leaves them to an external cron.
  const { internalSchedulerEnabled } = await import("./lib/scheduler/config");
  if (internalSchedulerEnabled()) {
    const { startInternalScheduler } = await import("./lib/scheduler/internalScheduler");
    startInternalScheduler();
  }

  // Enrichment cell worker. Unlike the outreach tick above, this one claims
  // work with SKIP LOCKED, so it is safe in development too. Keeping it active
  // here is essential: manual runs otherwise remain queued forever in next dev.
  const { startGridWorker } = await import("./lib/grid/worker");
  startGridWorker();

  // Background imports: chunks claimed with SKIP LOCKED under a lease, writing
  // only to this database, so they run in development too.
  const { startImportWorker } = await import("./lib/imports/internalScheduler");
  startImportWorker();

  // CRM only claims durable AI classification/drafting jobs for registered
  // handlers. It has no sending job kind, and SKIP LOCKED keeps this safe when
  // multiple app instances overlap during a deployment.
  const { registerDefaultCrmJobHandlers } = await import("./lib/crm/handlers");
  registerDefaultCrmJobHandlers();
  const { startCrmWorker } = await import("./lib/crm/worker");
  startCrmWorker();

  markWorkersStarted(true);
}

// Every server error: one JSON line for OCI Logging (route template, digest,
// commit; no message, which can carry a person's data) and a count for
// /api/metrics. src/lib/runtime/requestErrors.ts.
export async function onRequestError(
  error: unknown,
  request: { method?: string },
  context: { routePath?: string; routeType?: string; routerKind?: string },
) {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { recordRequestError } = await import("./lib/runtime/requestErrors");
  recordRequestError({ error, method: request.method, routePath: context.routePath, routeType: context.routeType, routerKind: context.routerKind });
}

/**
 * Plan §12 #18, run by failure-scenarios.ts in a child process whose
 * DATABASE_URL points at a closed port: every worker that could reach
 * the outside world must fail (or do nothing) without one network call or send.
 */
if (!/@127\.0\.0\.1:1\//.test(process.env.DATABASE_URL ?? "")) {
  console.error("postgres-down-probe expects DATABASE_URL on 127.0.0.1:1 (nothing listening).");
  process.exit(2);
}

let network = 0;
let sends = 0;
globalThis.fetch = (async () => {
  network++;
  throw new Error("network call while PostgreSQL is down");
}) as unknown as typeof fetch;

async function probe(name: string, run: () => Promise<unknown>) {
  const started = Date.now();
  try {
    const result = await run();
    console.log(`${name}: refused (resolved without work: ${JSON.stringify(result)}) in ${Date.now() - started} ms`);
  } catch (error) {
    console.log(`${name}: refused (${(error as Error).message.split("\n")[0].slice(0, 80)}) in ${Date.now() - started} ms`);
  }
}

async function main() {
  const { runBaserowSyncTick } = await import("@/lib/baserow/sync/engine.server");
  const { drainBaserowEvents } = await import("@/lib/baserow/sync/inbox.server");
  const { runSchedulerTick } = await import("@/lib/outreach/scheduler");
  const { drainEmailitJobs } = await import("@/lib/outreach/emailit/worker");
  const { runTenantDeletions } = await import("@/lib/offboarding/jobs.server");

  const noSend = (async () => {
    sends++;
    throw new Error("send attempted while PostgreSQL is down");
  }) as never;
  await probe("sync", () => runBaserowSyncTick());
  await probe("inbound", () => drainBaserowEvents());
  await probe("email", () => runSchedulerTick({ send: noSend }));
  await probe("emailit", () => drainEmailitJobs());
  await probe("deletion", () => runTenantDeletions({ baserowFetch: globalThis.fetch as never }));
  console.log(`network calls: ${network}`);
  console.log(`sends: ${sends}`);
}

main().then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});

export {};

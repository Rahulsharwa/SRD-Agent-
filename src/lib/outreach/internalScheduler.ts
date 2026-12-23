import { drainEmailitJobs, reconcileEmailitCampaignSends } from "./emailit/worker";
/**
 * In-process replacement for external cron hitting /api/outreach/tick.
 * Safe with more than one instance (a second VM behind the load balancer,
 * or the overlap of a rolling deploy): every instance may tick, and the
 * database decides who sends — the mailbox's turn is a compare-and-set on
 * next_email_time, queue rows are claimed FOR UPDATE SKIP LOCKED, and the
 * unique (lead, step) claim with its lease version fences the provider call.
 * scripts/e2e/multi-instance-send.ts proves it with two processes, including
 * a SIGTERM mid-send.
 *
 * Started once from instrumentation.ts at process boot. This is only the send
 * tick (every TICK_INTERVAL_MS, default 1 min). The daily queue rebuild is
 * each organization's daily rollover in src/lib/scheduler/ — at a fixed
 * wall-clock time claimed in scheduled_job_runs, not an "every 24h since
 * boot" timer (that was tried and rejected: a restart resets the clock, so
 * the rebuild time drifted with every deploy).
 *
 * Guards against overlapping tick runs and swallows/logs errors so one bad
 * tick can't kill the loop or crash the process.
 */
import { runSchedulerTick } from "./scheduler";
import { resumeGenerationJobs } from "./intelligence/jobs";
import { reconcileUnsettledSends } from "./sendReconcile";
import { beat } from "@/lib/monitoring/heartbeat";
import { track, unlessShuttingDown } from "@/lib/runtime/shutdown";

const TICK_INTERVAL_MS = Number(process.env.OUTREACH_TICK_INTERVAL_MS ?? 60_000);
/** Every this many ticks (~15 min), settle sends left without a result (sendReconcile.ts). */
const RECONCILE_EVERY_TICKS = 15;

let started = false;
let tickRunning = false;
let tickCount = 0;

async function safeTick() {
  if (tickRunning) {
    console.warn("[outreach/internalScheduler] previous tick still running — skipping this cycle");
    return;
  }
  tickRunning = true;
  // Bulk email writing and research (ADR-006 §8) run beside the tick, never inside it:
  // this only resumes queued jobs and jobs a stopped process left behind.
  void track(() => resumeGenerationJobs()).catch((err: unknown) => console.error("[outreach/internalScheduler] generation jobs:", err));
  try {
    await drainEmailitJobs();
    const result = await runSchedulerTick();
    tickCount += 1;
    // One-line heartbeat every 10 ticks (~10 min at the default interval)
    // instead of every tick, so logs stay readable but liveness is still visible.
    if (tickCount % 10 === 0 || result.sent > 0 || result.failed > 0) {
      console.log(`[outreach/internalScheduler] tick #${tickCount}:`, result);
    }
    if (tickCount % RECONCILE_EVERY_TICKS === 1) {
      await reconcileEmailitCampaignSends();
      const settled = await reconcileUnsettledSends();
      if (settled.checked > 0) console.log("[outreach/internalScheduler] unsettled sends:", settled);
    }
  } catch (err) {
    console.error("[outreach/internalScheduler] tick threw:", err);
  } finally {
    tickRunning = false;
    beat("outreach-scheduler");
  }
}

/** Starts the tick loop. Idempotent — safe to call more than once (e.g. Next.js may invoke register() more than once in some setups); only the first call has any effect. */
export function startInternalOutreachScheduler() {
  if (started) return;
  started = true;

  console.log(`[outreach/internalScheduler] starting — tick every ${TICK_INTERVAL_MS}ms`);

  setInterval(() => void unlessShuttingDown(safeTick), TICK_INTERVAL_MS);

  // Fire an initial tick shortly after boot instead of waiting a full
  // interval, so a restart doesn't leave sends idle for up to a minute.
  setTimeout(() => void unlessShuttingDown(safeTick), 5_000);
}

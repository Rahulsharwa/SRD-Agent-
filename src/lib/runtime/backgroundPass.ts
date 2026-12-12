import "server-only";

import { claimSlot, finishSlot } from "@/lib/scheduler/claims";
import { serializeError } from "@/lib/linkedin/serializeError";

/**
 * The background work, as ONE awaited pass, for hosts with no long-lived
 * process: on Netlify the in-process loops are off (backgroundWork.ts), and
 * the scheduled function netlify/functions/background-tick.mts calls
 * POST /api/runtime/background-pass once a minute, which runs this.
 *
 * Exactly one pass runs per minute: it claims the minute in
 * scheduled_job_runs (job "background-pass"), the same claim table the
 * scheduler uses. The email and WhatsApp senders have no lock of their own,
 * so passes must not overlap; a pass stops starting new steps after
 * BUDGET_MS, well inside one minute, and Netlify ends a function before the
 * next minute's pass begins.
 *
 * Each step is what the matching loop in instrumentation.ts does on one
 * tick. Steps run in turn and a failing step never stops the ones after it.
 * On a server that keeps the loops (Docker, a VPS) nothing calls this.
 */

export const BACKGROUND_PASS_JOB = "background-pass";
const BUDGET_MS = 20_000;

type StepResult = { step: string; ok: boolean; ms: number; result?: unknown; error?: string };

export type BackgroundPassResult =
  | { ran: false; reason: string; minute: string }
  | { ran: true; minute: string; steps: StepResult[]; skipped: string[] };

function minuteSlot(now: Date): Date {
  const slot = new Date(now);
  slot.setUTCSeconds(0, 0);
  return slot;
}

export async function runBackgroundPass(now = new Date()): Promise<BackgroundPassResult> {
  const slot = minuteSlot(now);
  const minute = slot.toISOString();
  const claim = await claimSlot(BACKGROUND_PASS_JOB, slot, now);
  if (claim !== "claimed") return { ran: false, reason: claim === "taken" ? "this minute already ran" : "scheduled_job_runs is missing", minute };

  const started = Date.now();
  const steps: StepResult[] = [];
  const skipped: string[] = [];
  const production = process.env.NODE_ENV === "production";
  const minuteOfHour = slot.getUTCMinutes();

  async function step(name: string, fn: () => Promise<unknown>) {
    if (Date.now() - started > BUDGET_MS) {
      skipped.push(name);
      return;
    }
    const t0 = Date.now();
    try {
      const result = await fn();
      steps.push({ step: name, ok: true, ms: Date.now() - t0, result });
    } catch (error) {
      console.error(`[background-pass] ${name} failed:`, error);
      steps.push({ step: name, ok: false, ms: Date.now() - t0, error: serializeError(error) });
    }
  }

  // CRM job handlers map job kinds to code; registering is idempotent.
  const { registerDefaultCrmJobHandlers } = await import("@/lib/crm/handlers");
  registerDefaultCrmJobHandlers();

  if (production) {
    // The outreach loop: queued Emailit jobs, then one send tick; sends left
    // without a result are settled every 15 minutes.
    await step("outreach", async () => {
      const { drainEmailitJobs } = await import("@/lib/outreach/emailit/worker");
      const { runSchedulerTick } = await import("@/lib/outreach/scheduler");
      await drainEmailitJobs();
      return runSchedulerTick();
    });
    if (minuteOfHour % 15 === 0) {
      await step("outreach-reconcile", async () => {
        const { reconcileEmailitCampaignSends } = await import("@/lib/outreach/emailit/worker");
        const { reconcileUnsettledSends } = await import("@/lib/outreach/sendReconcile");
        await reconcileEmailitCampaignSends();
        return reconcileUnsettledSends();
      });
    }
    await step("whatsapp-campaigns", async () => {
      const { runWhatsappCampaignTick } = await import("@/lib/whatsapp/campaigns/engine");
      return runWhatsappCampaignTick();
    });
    await step("ai-calling", async () => {
      const { runAiCallingTick } = await import("@/lib/calls/aiCampaigns/engine");
      return runAiCallingTick();
    });
    await step("baserow-sync", async () => {
      const { runBaserowSyncPass } = await import("@/lib/baserow/sync/internalScheduler");
      return runBaserowSyncPass();
    });
  }

  // INTERNAL_SCHEDULER=false still hands the scheduled jobs to an external cron.
  const { scheduledJobsEnabled } = await import("@/lib/scheduler/config");
  if (scheduledJobsEnabled()) {
    await step("scheduled-jobs", async () => {
      const { runSchedulerPass } = await import("@/lib/scheduler/internalScheduler");
      return runSchedulerPass(now);
    });
  }

  await step("crm-worker", async () => {
    const { drainOnce } = await import("@/lib/crm/worker");
    await drainOnce();
  });
  await step("grid-worker", async () => {
    const { drainOnce } = await import("@/lib/grid/worker");
    await drainOnce();
  });
  if (production) {
    await step("generation-jobs", async () => {
      const { resumeGenerationJobs } = await import("@/lib/outreach/intelligence/jobs");
      await resumeGenerationJobs();
    });
  }

  const failed = steps.filter((s) => !s.ok).map((s) => s.step);
  await finishSlot(BACKGROUND_PASS_JOB, slot, failed.length ? `failed: ${failed.join(", ")}` : null);
  return { ran: true, minute, steps, skipped };
}

import "server-only";

import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { pruneJobHistory } from "@/jobs/resetDailyLimits";
import { replayLinkedinWebhooks } from "@/jobs/replayLinkedinWebhooks";
import { runOutreach } from "@/jobs/runOutreach";
import { runSearchQueue } from "@/jobs/runSearchQueue";
import { startTrackedJob } from "@/lib/linkedin/jobTracker";
import { jobRuns } from "@/lib/linkedin/schema";
import { runCrmAutoFollowUps } from "@/lib/crm/autoFollowUps";
import { runDueFollowUpDrafts } from "@/lib/crm/dueFollowUpDrafts";
import { pruneClaims } from "./claims";
import type { PlatformJobName } from "./schedules";

/**
 * What each platform-wide scheduled job does: exactly what its endpoint does
 * when the cron (Bearer CRON_SECRET) calls it — every organization, the same
 * functions, the same JobRun tracking. Used by the in-process scheduler and
 * by those endpoints, so the two cannot drift apart.
 */
export type StartedJob = {
  /** What the endpoint answers. */
  body: Record<string, unknown>;
  /** Settles when the work ends (never rejects): null on success, else the error. */
  done: Promise<string | null>;
};

const finished: Promise<string | null> = Promise.resolve(null);

export async function startPlatformJob(name: PlatformJobName): Promise<StartedJob> {
  switch (name) {
    case "discovery-fixtures": {
      const { runScheduledDiscoveryFixtures } = await import("@/lib/discovery/execution/scheduled");
      const executions = await runScheduledDiscoveryFixtures();
      return { body: { ok: true, executions }, done: finished };
    }
    case "discovery-live": {
      const { resumeLiveExecutions } = await import("@/lib/discovery/execution/live-runner");
      const { resumePipelines } = await import("@/lib/discovery/pipeline/pipeline.server");
      const executions = await resumeLiveExecutions();
      const pipelines = await resumePipelines();
      return { body: { ok: true, executions, pipelines }, done: finished };
    }
    case "linkedin-run-outreach": {
      const { runId, done } = await startTrackedJob("run-outreach", () => runOutreach({}));
      return { body: { ok: true, runId }, done };
    }
    case "linkedin-run-search-queue": {
      // runSearchQueue refuses to run beside an active run anyway; checking
      // first keeps Job History free of no-op runs. JobRun is shared by every
      // organization, so this lock is global by design.
      const [alreadyRunning] = await db
        .select()
        .from(jobRuns)
        .where(and(eq(jobRuns.job, "run-search-queue"), eq(jobRuns.status, "RUNNING")))
        .limit(1);
      if (alreadyRunning) return { body: { ok: true, runId: alreadyRunning.id, alreadyRunning: true }, done: finished };
      const { runId, done } = await startTrackedJob("run-search-queue", (id) => runSearchQueue(id, { accountIds: undefined }));
      return { body: { ok: true, runId }, done };
    }
    case "linkedin-replay-webhooks": {
      let summary: Awaited<ReturnType<typeof replayLinkedinWebhooks>> | null = null;
      const { runId, done } = await startTrackedJob("replay-linkedin-webhooks", async () => {
        summary = await replayLinkedinWebhooks(100, undefined);
      });
      return { body: { ok: true, runId, summary }, done };
    }
    case "crm-auto-follow-ups": {
      const summary = await runCrmAutoFollowUps();
      return { body: { ok: true, summary }, done: finished };
    }
    case "crm-due-follow-up-drafts": {
      const summary = await runDueFollowUpDrafts();
      return { body: { ok: true, summary }, done: finished };
    }
    case "social-publishing": {
      const { runSocialPublishing } = await import("@/lib/social/publisher.server");
      const summary = await runSocialPublishing();
      return { body: { ok: true, ...summary }, done: finished };
    }
    case "social-analytics": {
      const { runSocialAnalytics } = await import("@/lib/social/publisher.server");
      const summary = await runSocialAnalytics();
      return { body: { ok: true, ...summary }, done: finished };
    }
    case "monitoring-checks": {
      const { runMonitoringChecks } = await import("@/lib/monitoring/checks.server");
      const summary = await runMonitoringChecks();
      return { body: { ok: true, ...summary }, done: finished };
    }
    case "tenant-deletion": {
      const { runTenantDeletions } = await import("@/lib/offboarding/jobs.server");
      const summary = await runTenantDeletions();
      return { body: { ok: true, ...summary }, done: finished };
    }
    case "analytics-refresh":
    case "analytics-rebuild": {
      const { runAnalyticsRollups, REBUILD_DAYS } = await import("@/lib/analytics/jobs.server");
      const summary = await runAnalyticsRollups(name === "analytics-refresh" ? 2 : REBUILD_DAYS);
      return { body: { ok: true, ...summary }, done: finished };
    }
    case "history-prune": {
      // Shared history, once a day for the whole platform (it used to ride
      // along with the LinkedIn daily reset, which is now per organization).
      await pruneJobHistory();
      const prunedClaims = await pruneClaims();
      return { body: { ok: true, prunedClaims }, done: finished };
    }
  }
}

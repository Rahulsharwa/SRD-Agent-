import "server-only";

import { runCrmAutoFollowUps } from "@/lib/crm/autoFollowUps";
import { runDueFollowUpDrafts } from "@/lib/crm/dueFollowUpDrafts";
import { pruneClaims } from "./claims";
import type { PlatformJobName } from "./schedules";

/**
 * What each platform-wide scheduled job does: exactly what its endpoint does
 * when the cron (Bearer CRON_SECRET) calls it — every organization, the same
 * functions. Used by the in-process scheduler and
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
      // The scheduler's own slot claims, once a day for the whole platform.
      const prunedClaims = await pruneClaims();
      return { body: { ok: true, prunedClaims }, done: finished };
    }
  }
}

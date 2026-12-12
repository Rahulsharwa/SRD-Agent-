/**
 * What the in-process scheduler runs, and when. Pure data (client-safe) so
 * tests and docs can read it; what each job does is in jobs.ts.
 *
 * Two kinds of work:
 *
 * - Platform-wide jobs below, each one slot at a time across every
 *   organization (the job's own code iterates organizations).
 * - The daily rollover, once per organization at the start of that
 *   organization's day (Settings → Organization → Time zone / New day starts
 *   at): builds its email queues, renews its Gmail watches, resets its
 *   LinkedIn daily limits. Its claim key is `daily-rollover:<organization id>`.
 *
 * All times are UTC unless a job names a zone.
 */
import { discoveryFixtureScheduleEnabled } from "@/lib/discovery/execution/fixture-config";
import { dailyAt, everyMinutes, type Schedule } from "./slots";

export type PlatformJobName =
  | "linkedin-run-outreach"
  | "linkedin-run-search-queue"
  | "linkedin-replay-webhooks"
  | "crm-auto-follow-ups"
  | "crm-due-follow-up-drafts"
  | "history-prune"
  | "discovery-fixtures"
  | "discovery-live"
  | "social-publishing"
  | "social-analytics"
  | "monitoring-checks"
  | "analytics-refresh"
  | "analytics-rebuild"
  | "tenant-deletion";

export type PlatformJob = {
  name: PlatformJobName;
  schedule: Schedule;
  /**
   * Run in-process. When false the job is only run by its endpoint (a click
   * or an external cron) exactly as before, without slot dedupe.
   */
  enabled: boolean;
  /** The HTTP route that also runs it, if any: its migration-mode block applies here too. */
  endpoint?: string;
  description: string;
};

export const PLATFORM_JOBS: readonly PlatformJob[] = [
  {
    name: "discovery-fixtures",
    schedule: everyMinutes(1),
    get enabled() { return discoveryFixtureScheduleEnabled(); },
    description: "Advance synthetic discovery batches on an explicitly enabled local QA database",
  },
  {
    // A live keyword run is driven in-process from the click that starts it;
    // this picks up runs whose driver was lost to a restart or deploy.
    name: "discovery-live",
    schedule: everyMinutes(2),
    get enabled() { return process.env.NODE_ENV === "production" && process.env.PAUSE_DISCOVERY_LIVE !== "true"; },
    description: "Resume live AI Keyword Discovery runs (Apify Google search) and lead pipelines (enrich → verify → research → sync) that lost their driver",
  },
  {
    name: "linkedin-run-outreach",
    schedule: everyMinutes(30),
    enabled: true,
    endpoint: "/api/linkedin/jobs/run-outreach",
    description: "LinkedIn invitations and follow-ups (each account's limits and working hours apply)",
  },
  {
    // Not scheduled yet: today the search queue runs when someone clicks Run.
    // Set `enabled: true` to work it every 10 minutes (the endpoint then
    // dedupes external cron calls against the same slots).
    name: "linkedin-run-search-queue",
    schedule: everyMinutes(10),
    enabled: false,
    endpoint: "/api/linkedin/jobs/run-search-queue",
    description: "LinkedIn search queue",
  },
  {
    name: "linkedin-replay-webhooks",
    schedule: everyMinutes(10),
    enabled: true,
    endpoint: "/api/linkedin/jobs/replay-webhooks",
    description: "Retry LinkedIn webhook deliveries that failed",
  },
  {
    // Each run sends at most one follow-up per sending account; the
    // per-account gap (Sending rules, default 30 min) does the spacing.
    name: "crm-auto-follow-ups",
    schedule: everyMinutes(5),
    enabled: true,
    description: "Automatic CRM follow-ups, one per sending account at a time (sequences with automatic follow-ups on)",
  },
  {
    name: "crm-due-follow-up-drafts",
    schedule: everyMinutes(5),
    enabled: true,
    description: "Draft the follow-ups reps scheduled (Follow up later) once their date comes, from the rep's note",
  },
  {
    // Webhook events, stuck claims, due dispatches (organizations with
    // auto-post on), then the Baserow outbox. PAUSE_SOCIAL_PUBLISHING=true stops it.
    name: "social-publishing",
    schedule: everyMinutes(1),
    enabled: true,
    description: "Social Media: publish due dispatches through Zernio and sync their status to Baserow",
  },
  {
    name: "social-analytics",
    schedule: everyMinutes(60),
    enabled: true,
    description: "Social Media: snapshot Zernio metrics for posts published in the last 90 days (each at most every 6 h)",
  },
  {
    // The §9 checks of docs/baserow-cloud/plan.md: results in monitoring_checks
    // (Settings → Monitoring), a change for the worse logged as an alert.
    name: "monitoring-checks",
    schedule: everyMinutes(1),
    get enabled() { return process.env.NODE_ENV === "production" && process.env.PAUSE_MONITORING !== "true"; },
    description: "Monitoring: stuck and duplicate sends, dead letters, workers, sync backlog and freshness, database, credentials",
  },
  {
    // Organization deletions (plan §3.9), each resumed where it stopped.
    // PAUSE_TENANT_DELETION=true holds them; the organization stays closed.
    name: "tenant-deletion",
    schedule: everyMinutes(2),
    get enabled() { return process.env.NODE_ENV === "production" && process.env.PAUSE_TENANT_DELETION !== "true"; },
    description: "Organization deletion: advance each requested deletion through its steps",
  },
  {
    // campaign_daily_metrics and api_usage_daily from their sources (plan §3.7).
    // PAUSE_ANALYTICS=true stops both; email events still refresh their own days.
    name: "analytics-refresh",
    schedule: everyMinutes(10),
    get enabled() { return process.env.NODE_ENV === "production" && process.env.PAUSE_ANALYTICS !== "true"; },
    description: "Analytics: recompute yesterday's and today's daily metrics and API usage for each organization",
  },
  {
    name: "analytics-rebuild",
    schedule: dailyAt("02:30", "UTC"),
    get enabled() { return process.env.NODE_ENV === "production" && process.env.PAUSE_ANALYTICS !== "true"; },
    description: "Analytics: rebuild the last 35 days of daily metrics and API usage, correcting any drift",
  },
  {
    name: "history-prune",
    schedule: dailyAt("00:00", "UTC"),
    enabled: true,
    description: "Prune LinkedIn job history and old scheduler claims",
  },
];

export function platformJob(name: PlatformJobName): PlatformJob {
  const job = PLATFORM_JOBS.find((j) => j.name === name);
  if (!job) throw new Error(`Unknown scheduled job ${name}`);
  return job;
}

export const ROLLOVER_JOB_PREFIX = "daily-rollover:";

export function rolloverJobName(organizationId: string): string {
  return `${ROLLOVER_JOB_PREFIX}${organizationId}`;
}

/** How long claim rows are kept. */
export const CLAIM_RETENTION_DAYS = 30;

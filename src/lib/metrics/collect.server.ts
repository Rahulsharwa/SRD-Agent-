import "server-only";

import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { CHECKS } from "@/lib/monitoring/rules";
import { lifecycle } from "@/lib/runtime/lifecycle";
import { requestErrorCounts } from "@/lib/runtime/requestErrors";
import { finite, metricName, SEVERITY, type Metric, type MetricsPayload } from "./metrics";

/**
 * The numbers /api/metrics reports, platform-wide (docs/deploy-oci.md §9).
 * Aggregates across organizations, like the monitoring checks: counts and
 * ages only, never a row's content or an organization's name.
 *
 * - queue_pending / queue_oldest_minutes, per Postgres queue
 * - sends_last_hour, per outcome (accepted, rejected, uncertain, in_progress)
 * - ai_calls_last_hour / ai_errors_last_hour / ai_cost_usd_last_hour, per provider
 * - check_severity (0 ok or unknown, 1 warning, 2 critical) and
 *   check_failing (rows not ok), per monitoring check
 * - request_errors_5m, database_up, ready, process memory and uptime
 */

const QUEUES = sql`
  select 'generation_jobs' as queue, count(*)::int as pending, extract(epoch from now() - min(created_at)) / 60 as oldest
    from outreach_generation_jobs where status in ('queued', 'running')
  union all
  select 'baserow_sync', count(*)::int, extract(epoch from now() - min(created_at)) / 60
    from baserow_sync_outbox where status = 'pending'
  union all
  select 'social_outbox', count(*)::int, extract(epoch from now() - min(created_at)) / 60
    from social_outbox where status = 'pending'
  union all
  select 'import_chunks', count(*)::int, extract(epoch from now() - min(created_at)) / 60
    from import_chunks where status = 'pending'
  union all
  select 'crm_auto_send', count(*)::int, extract(epoch from now() - min(auto_send_at)) / 60
    from crm_drafts where status = 'awaiting_review' and auto_send_at <= now()`;

const OUTCOMES = ["accepted", "rejected", "uncertain", "in_progress"] as const;

export async function collectMetrics(now = new Date()): Promise<MetricsPayload> {
  const metrics: Metric[] = [];
  const add = (name: string, value: unknown, dimensions?: Record<string, string>) =>
    metrics.push({ name: metricName(name), value: finite(value), ...(dimensions ? { dimensions } : {}) });

  const life = lifecycle();
  const errors = requestErrorCounts(5);
  const memory = process.memoryUsage();
  add("request_errors_5m", errors.recent);
  add("process_uptime_minutes", process.uptime() / 60);
  add("process_rss_mb", memory.rss / 1_048_576);
  add("process_heap_used_mb", memory.heapUsed / 1_048_576);

  let databaseUp = false;
  try {
    await db.execute(sql`select 1`);
    databaseUp = true;
  } catch {
    // Reported as database_up 0; nothing else can be measured.
  }
  add("database_up", databaseUp ? 1 : 0);
  add("ready", databaseUp && life.workersStarted && !life.shuttingDown ? 1 : 0);

  if (databaseUp) {
    for (const row of await db.execute<{ queue: string; pending: number; oldest: number | null }>(QUEUES)) {
      add("queue_pending", row.pending, { queue: row.queue });
      add("queue_oldest_minutes", row.oldest ?? 0, { queue: row.queue });
    }

    const sends = new Map((await db.execute<{ outcome: string; n: number }>(sql`
      select coalesce(outcome, 'in_progress') as outcome, count(*)::int as n
      from outreach_send_attempts where started_at > now() - interval '1 hour' group by 1`)).map((r) => [r.outcome, r.n]));
    for (const outcome of OUTCOMES) add("sends_last_hour", sends.get(outcome) ?? 0, { outcome });

    for (const row of await db.execute<{ provider: string; calls: number; errors: number; cost: string | null }>(sql`
      select provider, count(*)::int as calls,
        count(*) filter (where status not in ('success', 'completed', 'cancelled'))::int as errors,
        sum(coalesce(actual_cost, estimated_cost)) filter (where currency = 'USD') as cost
      from api_usage_events where occurred_at > now() - interval '1 hour' group by provider`)) {
      add("ai_calls_last_hour", row.calls, { provider: row.provider });
      add("ai_errors_last_hour", row.errors, { provider: row.provider });
      add("ai_cost_usd_last_hour", row.cost ?? 0, { provider: row.provider });
    }

    const checks = new Map((await db.execute<{ key: string; worst: number; failing: number }>(sql`
      select check_key as key,
        max(case status when 'critical' then ${SEVERITY.critical} when 'warning' then ${SEVERITY.warning} else 0 end)::int as worst,
        count(*) filter (where status in ('warning', 'critical'))::int as failing
      from monitoring_checks group by check_key`)).map((r) => [r.key, r]));
    for (const { key } of Object.values(CHECKS)) {
      const row = checks.get(key);
      add("check_severity", row?.worst ?? 0, { check: key });
      add("check_failing", row?.failing ?? 0, { check: key });
    }
  }

  return { time: now.toISOString(), version: process.env.APP_VERSION ?? null, commit: process.env.GIT_COMMIT ?? null, metrics };
}

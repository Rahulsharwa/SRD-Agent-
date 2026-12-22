import "server-only";

import { and, eq, inArray, isNull, ne, sql, type SQL } from "drizzle-orm";
import { platformCapUsd } from "@/lib/api-usage/budget-config";
import { budgetStatuses, platformMonthSpend } from "@/lib/api-usage/budgets";
import { organizations } from "@/lib/auth/schema";
import { db } from "@/lib/db";
import { suppressionFreshness } from "@/lib/suppression/freshness.server";
import { runInOrganization } from "@/lib/tenancy/scope";
import * as rules from "./rules";
import { ALERT_INTERVAL_MINUTES, alertEmail } from "./alerts";
import { CHECKS, type CheckResult } from "./rules";
import { monitoringChecks, type MonitoringCheckRow } from "./schema";

/**
 * The §9 checks (docs/baserow-cloud/plan.md), measured once a minute by the
 * platform job `monitoring-checks` (production only). Each check's current
 * result is one monitoring_checks row per organization (or null for the
 * platform's own). An organization's row is kept while it is not ok and set
 * back to ok when it clears, so healthy organizations add no rows. A change
 * for the worse is logged as an alert; Settings → Monitoring shows the rows
 * (the platform operator sees all of them, an organization's admins theirs).
 *
 * Read-only on business data. Backups are checked from what the database
 * server's pgBackRest scripts record in database_backups. Not checked here:
 * the tenant isolation test, which gates deployment.
 */

type Measured = { key: string; organizationId: string | null; result: CheckResult };
type Count = { organizationId: string; n: number };

const PER_ORG: readonly string[] = [CHECKS.stuckSend.key, CHECKS.uncertainEmails.key, CHECKS.duplicateSend.key, CHECKS.deadLetters.key, CHECKS.freshness.key, CHECKS.backlog.key, CHECKS.credentials.key, CHECKS.rowLimit.key, CHECKS.spendBudget.key];

export async function runMonitoringChecks(now = new Date()): Promise<{ checked: number; failing: number; alerts: number }> {
  const measured: Measured[] = [];
  const org = (key: string, organizationId: string, result: CheckResult) => measured.push({ key, organizationId, result });
  const platform = (key: string, result: CheckResult) => measured.push({ key, organizationId: null, result });

  // Email: a provider call still open, uncertain sends, duplicates.
  for (const row of await db.execute<{ organizationId: string; minutes: number }>(sql`
    select organization_id as "organizationId", extract(epoch from now() - min(started_at)) / 60 as minutes
    from outreach_send_attempts where finished_at is null and outcome is null and started_at < now() - interval '5 minutes'
    group by 1`)) org(CHECKS.stuckSend.key, row.organizationId, rules.stuckSend(Number(row.minutes)));

  const uncertain = await db.execute<{ organizationId: string; stale: number; review: number }>(sql`
    select c.organization_id as "organizationId",
      count(*) filter (where e.status = 'uncertain' and not exists (
        select 1 from outreach_send_attempts a where a.email_id = e.id and a.started_at > now() - interval '30 minutes'))::int as stale,
      count(*) filter (where e.status = 'manual_review')::int as review
    from outreach_emails e join outreach_leads l on l.id = e.lead_id join outreach_campaigns c on c.id = l.campaign_id
    where e.status in ('uncertain', 'manual_review')
    group by 1`);
  for (const row of uncertain) org(CHECKS.uncertainEmails.key, row.organizationId, rules.uncertainEmails(row.stale, row.review));

  const duplicates = await db.execute<Count>(sql`
    select "organizationId", count(*)::int as n from (
      select a.organization_id as "organizationId", a.email_id::text as k from outreach_send_attempts a
      where a.outcome = 'accepted' and a.provider_message_id is not null
      group by 1, 2 having count(distinct a.provider_message_id) > 1
      union all
      select c.organization_id, l.campaign_id::text || ':' || lower(e.recipient) || ':' || e.step_number
      from outreach_emails e join outreach_leads l on l.id = e.lead_id join outreach_campaigns c on c.id = l.campaign_id
      where e.status = 'sent' and e.recipient is not null and e.sent_at > now() - interval '30 days'
      group by 1, 2 having count(*) > 1
    ) d group by 1`);
  for (const row of duplicates) org(CHECKS.duplicateSend.key, row.organizationId, rules.duplicateSend(row.n));

  // Dead letters: sync rows and inbound events that gave up.
  const dead = new Map<string, { sync: number; events: number }>();
  for (const row of await db.execute<Count>(sql`select organization_id as "organizationId", count(*)::int as n from baserow_sync_outbox where status = 'dead_letter' group by 1`)) {
    dead.set(row.organizationId, { sync: row.n, events: 0 });
  }
  for (const row of await db.execute<Count>(sql`
    select organization_id as "organizationId", count(*)::int as n from crm_webhook_events
    where not processed and status = 'error' and retry_at is null and created_at > now() - interval '7 days' group by 1`)) {
    dead.set(row.organizationId, { sync: dead.get(row.organizationId)?.sync ?? 0, events: row.n });
  }
  for (const [organizationId, n] of dead) org(CHECKS.deadLetters.key, organizationId, rules.deadLetters(n.sync, n.events));

  // Baserow: backlog and paused quota groups, freshness where sync is on.
  const backlog = await db.execute<{ organizationId: string; open: number; oldestHours: number | null; circuitOpen: number }>(sql`
    select w.organization_id as "organizationId",
      (select count(*)::int from baserow_sync_outbox o where o.organization_id = w.organization_id and o.status in ('pending', 'retry_wait', 'processing', 'uncertain', 'reconciling')) as open,
      (select extract(epoch from now() - min(o.updated_at)) / 3600 from baserow_sync_outbox o
        where o.organization_id = w.organization_id and o.status in ('pending', 'retry_wait', 'uncertain')) as "oldestHours",
      (select count(*)::int from baserow_quota_groups g where g.organization_id = w.organization_id and g.circuit_state <> 'closed'
        and g.circuit_opened_at < now() - interval '15 minutes') as "circuitOpen"
    from baserow_workspaces w where w.sync_enabled group by w.organization_id`);
  for (const row of backlog) {
    const result = rules.backlog(row.open, row.oldestHours === null ? null : Number(row.oldestHours), row.circuitOpen);
    org(CHECKS.backlog.key, row.organizationId, result);
    await runInOrganization(row.organizationId, async () => {
      const fresh = await suppressionFreshness(now);
      org(CHECKS.freshness.key, row.organizationId, rules.freshness(fresh.state, fresh.ageMinutes));
    });
  }

  // Baserow row limits that are known.
  const limits = new Map<string, { name: string; used: number; limit: number }[]>();
  for (const row of await db.execute<{ organizationId: string; name: string; used: number; limit: number }>(sql`
    select organization_id as "organizationId", name, coalesce(rows_used, 0)::int as used, row_limit as "limit"
    from baserow_workspaces where row_limit is not null and row_limit > 0`)) {
    limits.set(row.organizationId, [...(limits.get(row.organizationId) ?? []), { name: row.name, used: Number(row.used), limit: Number(row.limit) }]);
  }
  for (const [organizationId, workspaces] of limits) org(CHECKS.rowLimit.key, organizationId, rules.rowLimit(workspaces));

  // Provider credentials that stopped working.
  const failedCredentials = new Map<string, string[]>();
  const addFailed = (organizationId: string, name: string) => failedCredentials.set(organizationId, [...(failedCredentials.get(organizationId) ?? []), name]);
  for (const row of await db.execute<{ organizationId: string; name: string }>(sql`
    select organization_id as "organizationId", 'Baserow: ' || name as name from baserow_connections where status = 'auth_failed' and disconnected_at is null`)) addFailed(row.organizationId, row.name);
  for (const row of await db.execute<{ organizationId: string; name: string }>(sql`
    select organization_id as "organizationId", 'Mailbox: ' || email_address as name from outreach_mailboxes where status = 'failed'`).catch(() => [])) addFailed(row.organizationId, row.name);
  for (const [organizationId, names] of failedCredentials) org(CHECKS.credentials.key, organizationId, rules.credentials(names));

  // API usage budgets, each organization's in its own scope.
  for (const row of await db.execute<{ organizationId: string }>(sql`
    select organization_id as "organizationId" from grid_providers where key = 'api-usage-budgets'`)) {
    const statuses = await runInOrganization(row.organizationId, budgetStatuses).catch(() => null);
    if (statuses?.length) org(CHECKS.spendBudget.key, row.organizationId, rules.spendBudget(statuses.map((b) => ({
      name: `${b.period} ${b.scope === "all" ? "total" : b.target} ${b.unit === "credits" ? "credit " : ""}budget`, spent: b.spent, limit: b.limit,
      refuses: b.action !== "notify", resumed: b.resumed, unit: b.unit ?? "usd",
    }))));
  }

  // Platform: model spend against PLATFORM_MONTHLY_AI_CAP_USD.
  platform(CHECKS.platformCap.key, rules.platformCap(await platformMonthSpend(now), platformCapUsd(process.env.PLATFORM_MONTHLY_AI_CAP_USD)));

  // Platform: workers, database.
  const workers = await db.execute<{ worker: string; minutes: number }>(sql`
    select worker, extract(epoch from now() - max(beat_at)) / 60 as minutes from worker_heartbeats
    where beat_at > now() - interval '1 day' group by worker order by worker`);
  platform(CHECKS.heartbeat.key, rules.heartbeat(workers.map((w) => ({ worker: w.worker, minutes: Number(w.minutes) }))));

  const [conn] = await db.execute<{ used: number; max: number }>(sql`
    select (select count(*)::int from pg_stat_activity) as used, current_setting('max_connections')::int as max`);
  platform(CHECKS.connections.key, rules.percentUsed("Connections", conn?.used ?? null, conn?.max ?? null, CHECKS.connections.percent));

  const limitMb = Number(process.env.DB_STORAGE_LIMIT_MB);
  const [size] = await db.execute<{ mb: number }>(sql`select round(pg_database_size(current_database()) / 1048576.0)::int as mb`);
  platform(CHECKS.storage.key, Number.isFinite(limitMb) && limitMb > 0
    ? rules.percentUsed("Storage (MB)", size?.mb ?? null, limitMb, CHECKS.storage.percent)
    : { status: "unknown", value: size?.mb ?? null, message: `Database is ${size?.mb ?? "?"} MB; set DB_STORAGE_LIMIT_MB to check it against the plan's limit.` });

  const [wal] = await db.execute<{ mode: string | null; lastArchivedAt: Date | null; lastFailedAt: Date | null; failedCount: number }>(sql`
    select current_setting('archive_mode', true) as mode, last_archived_time as "lastArchivedAt", last_failed_time as "lastFailedAt", failed_count::int as "failedCount"
    from pg_stat_archiver`).catch(() => [] as never[]);
  platform(CHECKS.walArchive.key, rules.walArchive({
    mode: wal?.mode ?? null, lastArchivedAt: wal?.lastArchivedAt ? new Date(wal.lastArchivedAt) : null,
    lastFailedAt: wal?.lastFailedAt ? new Date(wal.lastFailedAt) : null, failedCount: wal?.failedCount ?? 0,
  }));

  // Backups and drills the database server recorded (docker/postgres/bin/pgbackrest-record).
  const [backups] = await db.execute<{ goodAt: Date | null; lastAt: Date | null; lastOk: boolean | null; drillAt: Date | null; drillOk: boolean | null }>(sql`
    select
      (select max(finished_at) from database_backups where kind <> 'restore_drill' and ok) as "goodAt",
      last.finished_at as "lastAt", last.ok as "lastOk", drill.finished_at as "drillAt", drill.ok as "drillOk"
    from (select 1) as one
    left join lateral (select finished_at, ok from database_backups where kind <> 'restore_drill' order by finished_at desc limit 1) as last on true
    left join lateral (select finished_at, ok from database_backups where kind = 'restore_drill' order by finished_at desc limit 1) as drill on true`)
    .catch(() => [] as never[]);
  const at = (value: Date | null | undefined) => (value ? new Date(value) : null);
  platform(CHECKS.backup.key, rules.backup(
    backups?.goodAt ? { ok: true, finishedAt: new Date(backups.goodAt) } : null,
    backups?.lastAt ? { ok: Boolean(backups.lastOk), finishedAt: at(backups.lastAt)! } : null,
    now,
  ));
  platform(CHECKS.restoreDrill.key, rules.restoreDrill(backups?.drillAt ? { ok: Boolean(backups.drillOk), finishedAt: at(backups.drillAt)! } : null, now));

  return store(measured, now);
}

async function store(measured: Measured[], now: Date) {
  let alerts = 0;
  const worsened: Measured[] = [];
  const existing = await db.select().from(monitoringChecks);
  const keyOf = (key: string, organizationId: string | null) => `${key}|${organizationId ?? ""}`;
  const before = new Map(existing.map((row) => [keyOf(row.checkKey, row.organizationId), row]));
  const seen = new Set<string>();
  for (const { key, organizationId, result } of measured) {
    const id = keyOf(key, organizationId);
    seen.add(id);
    const previous = before.get(id);
    // Healthy organizations add no rows.
    if (organizationId && result.status === "ok" && !previous) continue;
    const failing = result.status === "warning" || result.status === "critical";
    if (failing && worse(result.status, previous)) {
      alerts += 1;
      worsened.push({ key, organizationId, result });
      console.error(`[monitoring] ${result.status.toUpperCase()} ${key}${organizationId ? ` org=${organizationId}` : ""}: ${result.message}`);
    }
    await upsert(key, organizationId, result, failing ? (previous?.firstFailedAt ?? now) : null, now);
  }
  await emailAlerts(worsened);
  // An organization's failing row whose condition cleared (it no longer measures anything) goes back to ok.
  for (const row of existing) {
    if (!row.organizationId || !PER_ORG.includes(row.checkKey) || seen.has(keyOf(row.checkKey, row.organizationId)) || row.status === "ok") continue;
    await db.update(monitoringChecks).set({ status: "ok", value: 0, message: "Cleared.", detail: null, firstFailedAt: null, checkedAt: now })
      .where(eq(monitoringChecks.id, row.id));
  }
  const failing = measured.filter((m) => m.result.status === "warning" || m.result.status === "critical").length;
  return { checked: measured.length, failing, alerts };
}

/**
 * One email per worsened check to ALERT_EMAIL_TO, at most once an hour per
 * check across every organization and instance: the hour is claimed in the
 * database before sending. Sent through the platform mailer (Emailit or
 * Resend; the log when neither is set). A failed send is logged, never thrown.
 */
async function emailAlerts(worsened: Measured[]) {
  const to = process.env.ALERT_EMAIL_TO?.trim();
  if (!to || !worsened.length) return;
  const byKey = new Map<string, Measured[]>();
  for (const item of worsened) byKey.set(item.key, [...(byKey.get(item.key) ?? []), item]);
  const orgIds = [...new Set(worsened.map((w) => w.organizationId).filter((id): id is string => Boolean(id)))];
  const names = new Map(orgIds.length
    ? (await db.select({ id: organizations.id, name: organizations.name }).from(organizations).where(inArray(organizations.id, orgIds))).map((o) => [o.id, o.name])
    : []);
  const { sendAuthEmail } = await import("@/lib/auth/email");
  for (const [key, items] of byKey) {
    // Claim the hour: stamp this check's rows unless one was stamped within it.
    const claimed = await db.execute<{ id: string }>(sql`
      update monitoring_checks set last_alerted_at = now()
      where check_key = ${key}
        and not exists (select 1 from monitoring_checks recent where recent.check_key = ${key}
                        and recent.last_alerted_at > now() - make_interval(mins => ${ALERT_INTERVAL_MINUTES}))
      returning id`);
    if (!claimed.length) continue;
    const label = Object.values(CHECKS).find((c) => c.key === key)?.label ?? key;
    const email = alertEmail({
      key, label, appUrl: process.env.NEXT_PUBLIC_APP_URL ?? process.env.APP_URL ?? null,
      items: items.map((i) => ({ status: i.result.status, message: i.result.message, organization: i.organizationId ? (names.get(i.organizationId) ?? "an organization") : null })),
    });
    try {
      await sendAuthEmail({ to, ...email });
    } catch (error) {
      console.error(`[monitoring] alert email for ${key} failed: ${error instanceof Error ? error.message : error}`);
    }
  }
}

const RANK = { ok: 0, unknown: 0, warning: 1, critical: 2 } as const;
function worse(status: MonitoringCheckRow["status"], previous: MonitoringCheckRow | undefined): boolean {
  return RANK[status] > RANK[previous?.status ?? "ok"];
}

async function upsert(key: string, organizationId: string | null, result: CheckResult, firstFailedAt: Date | null, now: Date) {
  const values = { status: result.status, value: result.value, message: result.message, detail: result.detail ?? null, firstFailedAt, checkedAt: now };
  const where = and(eq(monitoringChecks.checkKey, key), organizationId ? eq(monitoringChecks.organizationId, organizationId) : isNull(monitoringChecks.organizationId));
  const updated = await db.update(monitoringChecks).set(values).where(where).returning({ id: monitoringChecks.id });
  if (!updated.length) await db.insert(monitoringChecks).values({ checkKey: key, organizationId, ...values }).onConflictDoNothing();
}

export type MonitoringViewRow = MonitoringCheckRow & { organizationName: string | null };

/** What Settings → Monitoring shows: an organization's own rows; the platform operator also sees the platform's and every other organization's problems. */
export async function monitoringView(organizationId: string, operator: boolean) {
  const rows = (where: SQL | undefined) => db.select({ check: monitoringChecks, organizationName: organizations.name })
    .from(monitoringChecks).leftJoin(organizations, eq(organizations.id, monitoringChecks.organizationId)).where(where)
    .then((list) => list.map(({ check, organizationName }): MonitoringViewRow => ({ ...check, organizationName })));
  const own = await rows(eq(monitoringChecks.organizationId, organizationId));
  if (!operator) return { platform: [], organization: own, others: [] };
  return {
    platform: await rows(isNull(monitoringChecks.organizationId)),
    organization: own,
    others: await rows(and(ne(monitoringChecks.organizationId, organizationId), inArray(monitoringChecks.status, ["warning", "critical"]))),
  };
}

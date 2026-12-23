import { sql } from "drizzle-orm";
import { bigint, boolean, doublePrecision, index, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { organizations } from "@/lib/auth/schema";

/**
 * Engine monitoring (docs/baserow-cloud/plan.md §9), platform-wide: built by
 * scripts/create-baserow-limits-monitoring.ts; global in the tenancy
 * registry. A check about one organization names it; a platform check has
 * organization_id null. Only the platform operator reads every row; an
 * organization's admins read their own.
 */

export type MonitoringStatus = "ok" | "warning" | "critical" | "unknown";

/** Each background loop's last beat, per process (src/lib/monitoring/heartbeat.ts). */
export const workerHeartbeats = pgTable("worker_heartbeats", {
  worker: text("worker").notNull(),
  instance: text("instance").notNull(),
  beatAt: timestamp("beat_at", { withTimezone: true }).notNull().defaultNow(),
  detail: jsonb("detail"),
}, (t) => [primaryKey({ name: "worker_heartbeats_pkey", columns: [t.worker, t.instance] })]);

/** The current result of each check (one row per check and organization). */
export const monitoringChecks = pgTable("monitoring_checks", {
  id: uuid("id").primaryKey().defaultRandom(),
  checkKey: text("check_key").notNull(),
  organizationId: uuid("organization_id").references(() => organizations.id, { onDelete: "cascade" }),
  status: text("status").notNull().$type<MonitoringStatus>(),
  value: doublePrecision("value"),
  message: text("message"),
  detail: jsonb("detail"),
  /** When it stopped being ok; null while ok. */
  firstFailedAt: timestamp("first_failed_at", { withTimezone: true }),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
  /** When ALERT_EMAIL_TO was last emailed about this check (src/lib/monitoring/alerts.ts). */
  lastAlertedAt: timestamp("last_alerted_at", { withTimezone: true }),
}, (t) => [
  uniqueIndex("monitoring_checks_key_org_uq").on(t.checkKey, sql`coalesce(${t.organizationId}, '00000000-0000-0000-0000-000000000000'::uuid)`),
  index("monitoring_checks_org_idx").on(t.organizationId, t.status),
]);

export type MonitoringCheckRow = typeof monitoringChecks.$inferSelect;

export type DatabaseBackupKind = "full" | "diff" | "incr" | "restore_drill";

/**
 * Backups and restore drills of the database server, written by its
 * pgBackRest scripts (docker/postgres/bin/pgbackrest-record), never by the
 * app; db/migrations/202612221600-database-backups.sql.
 */
export const databaseBackups = pgTable("database_backups", {
  id: uuid("id").primaryKey().defaultRandom(),
  kind: text("kind").notNull().$type<DatabaseBackupKind>(),
  ok: boolean("ok").notNull(),
  label: text("label"),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }).notNull().defaultNow(),
  sizeBytes: bigint("size_bytes", { mode: "number" }),
  repoSizeBytes: bigint("repo_size_bytes", { mode: "number" }),
  detail: jsonb("detail"),
}, (t) => [index("database_backups_kind_finished_idx").on(t.kind, t.finishedAt.desc())]);

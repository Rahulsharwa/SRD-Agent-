import { sql } from "drizzle-orm";
import { boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

/**
 * An organization's deletion (docs/baserow-cloud/plan.md §3.9;
 * scripts/create-recovery-offboarding-tables.ts). The organization is named by
 * id with NO foreign key: the job outlives the organization, resumes after a
 * crash and keeps the evidence. Platform tables (GLOBAL in the registry).
 */
export type TenantDeletionStatus = "requested" | "running" | "completed" | "failed" | "cancelled";

export const tenantDeletionJobs = pgTable("tenant_deletion_jobs", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  organizationName: text("organization_name").notNull(),
  requestedBy: text("requested_by").notNull(),
  requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
  /** The customer authorized deleting their Baserow workspaces; otherwise they are only disconnected. */
  deleteBaserowWorkspaces: boolean("delete_baserow_workspaces").notNull().default(false),
  status: text("status").notNull().default("requested").$type<TenantDeletionStatus>(),
  /** Index of the next step to run (src/lib/offboarding/steps.ts). */
  step: integer("step").notNull().default(0),
  stepKey: text("step_key"),
  attempts: integer("attempts").notNull().default(0),
  error: text("error"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  /** What was removed, when and by whom; counts and ids only, no personal data. */
  evidence: jsonb("evidence").$type<Record<string, unknown>>().notNull().default({}),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("tenant_deletion_jobs_one_open_uq").on(t.organizationId).where(sql`status IN ('requested', 'running')`),
  index("tenant_deletion_jobs_status_idx").on(t.status, t.requestedAt),
]);

export type TenantDeletionResourceStatus = "pending" | "done" | "failed" | "skipped";

export const tenantDeletionResources = pgTable("tenant_deletion_resources", {
  id: uuid("id").primaryKey().defaultRandom(),
  jobId: uuid("job_id").notNull().references(() => tenantDeletionJobs.id, { onDelete: "cascade" }),
  /** baserow_workspace, baserow_connection, unipile_webhooks, r2_object, platform_credentials, postgres_table, … */
  kind: text("kind").notNull(),
  ref: text("ref").notNull(),
  label: text("label").notNull(),
  action: text("action").notNull().$type<"delete" | "disconnect" | "revoke">(),
  status: text("status").notNull().default("pending").$type<TenantDeletionResourceStatus>(),
  count: integer("count"),
  detail: text("detail"),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("tenant_deletion_resources_job_kind_ref_uq").on(t.jobId, t.kind, t.ref)]);

export type TenantDeletionJobRow = typeof tenantDeletionJobs.$inferSelect;
export type TenantDeletionResourceRow = typeof tenantDeletionResources.$inferSelect;

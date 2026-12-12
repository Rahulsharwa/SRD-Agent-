import { sql } from "drizzle-orm";
import { bigint, boolean, check, foreignKey, index, integer, jsonb, pgTable, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { organizations } from "@/lib/auth/schema";

/**
 * Baserow connections, quota groups, workspace assignments and credential
 * history (Phase 1 of docs/baserow-cloud/plan.md; created by
 * scripts/create-baserow-connection-tables.ts). All four are scoped.
 *
 * Responsibilities, as agreed for Phase 1:
 *  - connection: credentials (by reference), authentication, health;
 *  - quota group: shared concurrency, rate-limit cooldown, quota circuit;
 *  - workspace: which connection serves a purpose, row usage, blueprint.
 *
 * Credentials are NOT here. Each connection names a grid_providers row by
 * its per-organization key (`provider_key`), and the secret stays encrypted
 * in grid_provider_credentials like every integration's. Looking the row up
 * by (organization, key) means a connection can never reach another
 * organization's credentials, and the Social Media and Imported Leads
 * settings keep working on their rows (`social-baserow`,
 * `v2-provider-baserow`) unchanged.
 *
 * Cross-organization references are impossible at the database level: every
 * reference is a composite (organization_id, id) foreign key. A connection's
 * quota group must also share its origin (organization_id, id, origin).
 */

export type BaserowConnectionPurpose = "general" | "social" | "provisioning";
export type BaserowConnectionStatus = "unchecked" | "healthy" | "failing" | "auth_failed" | "disconnected";
export type BaserowQuotaScope = "account" | "workspace" | "instance";
export type BaserowWorkspacePurpose = "access" | "leads_crm" | "campaigns" | "social" | "custom";
export type BaserowCredentialSource = "created" | "rotated" | "legacy_settings" | "backfill" | "revoked";

export const baserowQuotaGroups = pgTable("baserow_quota_groups", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  origin: text("origin").notNull(),
  scope: text("scope").notNull().default("account").$type<BaserowQuotaScope>(),
  maxConcurrency: integer("max_concurrency").notNull().default(8),
  cooldownUntil: timestamp("cooldown_until", { withTimezone: true }),
  circuitState: text("circuit_state").notNull().default("closed").$type<"closed" | "open" | "half_open">(),
  circuitOpenedAt: timestamp("circuit_opened_at", { withTimezone: true }),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("baserow_quota_groups_org_id_uq").on(t.organizationId, t.id),
  unique("baserow_quota_groups_org_id_origin_uq").on(t.organizationId, t.id, t.origin),
  uniqueIndex("baserow_quota_groups_org_name_uq").on(t.organizationId, sql`lower(${t.name})`),
]);

export const baserowConnections = pgTable("baserow_connections", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  /** grid_providers.key of the row holding the encrypted credentials, in this organization. */
  providerKey: text("provider_key").notNull(),
  /** `native` (created here), `social` (social-baserow) or `imported_leads` (v2-provider-baserow). */
  storage: text("storage").notNull().$type<"native" | "social" | "imported_leads">(),
  name: text("name").notNull(),
  purpose: text("purpose").notNull().default("general").$type<BaserowConnectionPurpose>(),
  origin: text("origin").notNull(),
  deployment: text("deployment").notNull().$type<"cloud" | "self_hosted">(),
  authMethod: text("auth_method").notNull().$type<"token" | "password">(),
  /** The sign-in email for password connections (not secret; shown to admins). */
  accountEmail: text("account_email"),
  isDefault: boolean("is_default").notNull().default(false),
  quotaGroupId: uuid("quota_group_id").notNull(),
  status: text("status").notNull().default("unchecked").$type<BaserowConnectionStatus>(),
  lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  lastError: text("last_error"),
  lastHttpStatus: integer("last_http_status"),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  disconnectedAt: timestamp("disconnected_at", { withTimezone: true }),
}, (t) => [
  unique("baserow_connections_org_id_uq").on(t.organizationId, t.id),
  uniqueIndex("baserow_connections_org_provider_key_uq").on(t.organizationId, t.providerKey),
  uniqueIndex("baserow_connections_org_name_uq").on(t.organizationId, sql`lower(${t.name})`).where(sql`disconnected_at IS NULL`),
  uniqueIndex("baserow_connections_org_one_default_uq").on(t.organizationId).where(sql`is_default`),
  index("baserow_connections_quota_group_idx").on(t.organizationId, t.quotaGroupId),
  check("baserow_connections_default_is_general", sql`NOT ${t.isDefault} OR (${t.purpose} = 'general' AND ${t.disconnectedAt} IS NULL)`),
  check("baserow_connections_storage_key", sql`(${t.storage} = 'native' AND ${t.providerKey} = 'baserow-conn-' || ${t.id}::text)
    OR (${t.storage} = 'social' AND ${t.providerKey} = 'social-baserow')
    OR (${t.storage} = 'imported_leads' AND ${t.providerKey} = 'v2-provider-baserow')`),
  foreignKey({
    name: "baserow_connections_quota_group_fk",
    columns: [t.organizationId, t.quotaGroupId, t.origin],
    foreignColumns: [baserowQuotaGroups.organizationId, baserowQuotaGroups.id, baserowQuotaGroups.origin],
  }),
]);

export const baserowWorkspaces = pgTable("baserow_workspaces", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  connectionId: uuid("connection_id").notNull(),
  purpose: text("purpose").notNull().$type<BaserowWorkspacePurpose>(),
  name: text("name").notNull(),
  baserowWorkspaceId: integer("baserow_workspace_id"),
  databaseId: integer("database_id"),
  blueprintKey: text("blueprint_key"),
  blueprintVersion: text("blueprint_version"),
  status: text("status").notNull().default("unchecked"),
  rowsUsed: integer("rows_used"),
  rowLimit: integer("row_limit"),
  rowsCheckedAt: timestamp("rows_checked_at", { withTimezone: true }),
  /** Last structure check (Phase 2); `status` holds its result. */
  checkedAt: timestamp("checked_at", { withTimezone: true }),
  /** Phase 7: nothing is queued for or written to this workspace until an owner or admin switches it on. */
  syncEnabled: boolean("sync_enabled").notNull().default(false),
  syncEnabledAt: timestamp("sync_enabled_at", { withTimezone: true }),
  syncEnabledBy: text("sync_enabled_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("baserow_workspaces_org_id_uq").on(t.organizationId, t.id),
  uniqueIndex("baserow_workspaces_org_purpose_uq").on(t.organizationId, t.purpose).where(sql`purpose <> 'custom'`),
  uniqueIndex("baserow_workspaces_org_connection_ws_uq").on(t.organizationId, t.connectionId, t.baserowWorkspaceId).where(sql`baserow_workspace_id IS NOT NULL`),
  foreignKey({
    name: "baserow_workspaces_connection_fk",
    columns: [t.organizationId, t.connectionId],
    foreignColumns: [baserowConnections.organizationId, baserowConnections.id],
  }),
]);

/** Who changed which Baserow credential, and when. No secret material: a masked hint only. */
export const baserowCredentialVersions = pgTable("baserow_credential_versions", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  connectionId: uuid("connection_id").notNull(),
  version: integer("version").notNull(),
  source: text("source").notNull().$type<BaserowCredentialSource>(),
  authMethod: text("auth_method").notNull().$type<"token" | "password">(),
  keyHint: text("key_hint"),
  origin: text("origin").notNull(),
  changedBy: text("changed_by"),
  /** grid_provider_credentials.updated_at this version corresponds to; detects saves made in the older settings pages. */
  credentialUpdatedAt: timestamp("credential_updated_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, (t) => [
  uniqueIndex("baserow_credential_versions_org_connection_version_uq").on(t.organizationId, t.connectionId, t.version),
  foreignKey({
    name: "baserow_credential_versions_connection_fk",
    columns: [t.organizationId, t.connectionId],
    foreignColumns: [baserowConnections.organizationId, baserowConnections.id],
  }),
]);

/* ------------------------------------------------- Phase 2: the registry */

/**
 * The table registry (plan §3.1): one row per blueprint table in a workspace,
 * holding the Baserow table id once a structure check has found it. Its `id`
 * is the "table registry id" every later sync row names, so two workspaces
 * that both hold a Leads table never collide.
 * Created by scripts/create-baserow-registry-tables.ts.
 */
export const baserowTables = pgTable("baserow_tables", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull(),
  key: text("key").notNull(),
  name: text("name").notNull(),
  baserowTableId: integer("baserow_table_id"),
  direction: text("direction").notNull().$type<"push" | "pull" | "both">(),
  customerCreates: text("customer_creates").notNull().$type<"yes" | "validated" | "draft" | "no">(),
  optional: boolean("optional").notNull().default(false),
  status: text("status").notNull().default("unchecked").$type<"unchecked" | "ok" | "missing_fields" | "broken" | "missing">(),
  rowCount: integer("row_count"),
  syncStatus: text("sync_status").notNull().default("not_started"),
  lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
  lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
  /** Last successful reconcile from Baserow: the freshness clock for Leads, CRM Pipeline and Suppressions (plan §5.1). Set by the sync (Phase 7). */
  lastReconciledAt: timestamp("last_reconciled_at", { withTimezone: true }),
  /** The Baserow webhook that posts this table's row events to AgentSDR (Phase 7), and its secret (encrypted). */
  webhookId: integer("webhook_id"),
  webhookSecret: text("webhook_secret"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("baserow_tables_org_id_uq").on(t.organizationId, t.id),
  uniqueIndex("baserow_tables_org_workspace_key_uq").on(t.organizationId, t.workspaceId, t.key),
  uniqueIndex("baserow_tables_org_workspace_baserow_uq").on(t.organizationId, t.workspaceId, t.baserowTableId).where(sql`baserow_table_id IS NOT NULL`),
  foreignKey({
    name: "baserow_tables_workspace_fk",
    columns: [t.organizationId, t.workspaceId],
    foreignColumns: [baserowWorkspaces.organizationId, baserowWorkspaces.id],
  }),
]);

/** The field registry: one row per blueprint field of a registered table, with what the last check found. */
export const baserowFields = pgTable("baserow_fields", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  tableId: uuid("table_id").notNull(),
  key: text("key").notNull(),
  name: text("name").notNull(),
  kind: text("kind").notNull(),
  expectedType: text("expected_type").notNull(),
  /** Options, decimal places or link target the blueprint expects. */
  expected: jsonb("expected").notNull().default({}).$type<Record<string, unknown>>(),
  baserowFieldId: integer("baserow_field_id"),
  actualName: text("actual_name"),
  actualType: text("actual_type"),
  required: boolean("required").notNull().default(false),
  owner: text("owner").notNull().$type<"agentsdr" | "baserow" | "both">(),
  status: text("status").notNull().default("unchecked"),
  detail: text("detail"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("baserow_fields_org_table_key_uq").on(t.organizationId, t.tableId, t.key),
  foreignKey({
    name: "baserow_fields_table_fk",
    columns: [t.organizationId, t.tableId],
    foreignColumns: [baserowTables.organizationId, baserowTables.id],
  }).onDelete("cascade"),
]);

/** Every Fix automatically (and, from Phase 11, blueprint upgrade): what differed, the plan, each step's result, the verifying check. */
export const baserowSchemaMigrations = pgTable("baserow_schema_migrations", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull(),
  blueprintKey: text("blueprint_key").notNull(),
  fromVersion: text("from_version"),
  toVersion: text("to_version").notNull(),
  kind: text("kind").notNull().default("fix").$type<"fix" | "upgrade" | "conversion">(),
  /** A conversion's table and field (Phase 11). */
  tableKey: text("table_key"),
  fieldKey: text("field_key"),
  status: text("status").notNull().default("running").$type<"running" | "applied" | "partial" | "failed">(),
  differences: jsonb("differences").notNull().default({}).$type<Record<string, unknown>>(),
  plan: jsonb("plan").notNull().default({}).$type<Record<string, unknown>>(),
  results: jsonb("results").notNull().default([]).$type<unknown[]>(),
  error: text("error"),
  startedBy: text("started_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  appliedAt: timestamp("applied_at", { withTimezone: true }),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
}, (t) => [
  index("baserow_schema_migrations_org_workspace_idx").on(t.organizationId, t.workspaceId, t.createdAt.desc()),
  uniqueIndex("baserow_schema_migrations_one_running_uq").on(t.organizationId, t.workspaceId).where(sql`status = 'running'`),
  foreignKey({
    name: "baserow_schema_migrations_workspace_fk",
    columns: [t.organizationId, t.workspaceId],
    foreignColumns: [baserowWorkspaces.organizationId, baserowWorkspaces.id],
  }),
]);

/**
 * Before a guided conversion changes a field's type (Phase 11, plan §10):
 * each non-empty value it held, and what it became or that it was lost.
 * Created by scripts/add-baserow-schema-conversions.ts.
 */
export const baserowFieldBackups = pgTable("baserow_field_backups", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  migrationId: uuid("migration_id").notNull().references(() => baserowSchemaMigrations.id, { onDelete: "cascade" }),
  tableId: uuid("table_id").notNull(),
  fieldKey: text("field_key").notNull(),
  baserowRowId: integer("baserow_row_id").notNull(),
  entityId: text("entity_id"),
  oldType: text("old_type").notNull(),
  oldValue: jsonb("old_value").notNull().$type<unknown>(),
  converted: jsonb("converted").$type<unknown>(),
  outcome: text("outcome").notNull().$type<"converted" | "lost">(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("baserow_field_backups_org_migration_row_uq").on(t.organizationId, t.migrationId, t.baserowRowId),
  foreignKey({ name: "baserow_field_backups_table_fk", columns: [t.organizationId, t.tableId], foreignColumns: [baserowTables.organizationId, baserowTables.id] }).onDelete("cascade"),
]);

/* ------------------------------------------------------ Phase 7: the sync */

/**
 * (table registry id, entity) → Baserow row id, with the values last written
 * to or read from Baserow: the base of the three-way compare (plan §3.2, §5).
 * `entity_id` is text: most tables use the PostgreSQL id, roll-ups a
 * deterministic key. Created by scripts/create-baserow-sync-tables.ts.
 */
export const baserowRowMap = pgTable("baserow_row_map", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  tableId: uuid("table_id").notNull(),
  entityId: text("entity_id").notNull(),
  baserowRowId: integer("baserow_row_id"),
  localVersion: bigint("local_version", { mode: "number" }).notNull().default(0),
  /** The `AgentSDR Version` last written to the row: an older one read back is a late, stale write. */
  lastSyncedVersion: bigint("last_synced_version", { mode: "number" }).notNull().default(0),
  lastSyncedHash: text("last_synced_hash"),
  lastSyncedValues: jsonb("last_synced_values").notNull().default({}).$type<Record<string, unknown>>(),
  remoteModifiedAt: timestamp("remote_modified_at", { withTimezone: true }),
  lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
  tombstonedAt: timestamp("tombstoned_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("baserow_row_map_org_table_entity_uq").on(t.organizationId, t.tableId, t.entityId),
  uniqueIndex("baserow_row_map_org_table_row_uq").on(t.organizationId, t.tableId, t.baserowRowId).where(sql`baserow_row_id IS NOT NULL`),
  foreignKey({ name: "baserow_row_map_table_fk", columns: [t.organizationId, t.tableId], foreignColumns: [baserowTables.organizationId, baserowTables.id] }).onDelete("cascade"),
]);

export type BaserowOutboxStatus = "pending" | "processing" | "uncertain" | "reconciling" | "synced" | "retry_wait" | "conflict" | "manual_review" | "blocked" | "dead_letter";

/** One row per (table registry id, entity), not per change; filled by triggers on the source tables. */
export const baserowSyncOutbox = pgTable("baserow_sync_outbox", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  tableId: uuid("table_id").notNull(),
  entityId: text("entity_id").notNull(),
  operation: text("operation").notNull().default("upsert").$type<"upsert" | "delete">(),
  desiredVersion: bigint("desired_version", { mode: "number" }).notNull().default(0),
  claimedVersion: bigint("claimed_version", { mode: "number" }),
  completedVersion: bigint("completed_version", { mode: "number" }).notNull().default(0),
  leaseVersion: bigint("lease_version", { mode: "number" }).notNull().default(0),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  requestStartedAt: timestamp("request_started_at", { withTimezone: true }),
  status: text("status").notNull().default("pending").$type<BaserowOutboxStatus>(),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  /** Write every field, not only the changed ones (a stale-write repair). */
  repair: boolean("repair").notNull().default(false),
  errorCode: text("error_code"),
  error: text("error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("baserow_sync_outbox_org_table_entity_uq").on(t.organizationId, t.tableId, t.entityId),
  index("baserow_sync_outbox_org_status_idx").on(t.organizationId, t.status),
  foreignKey({ name: "baserow_sync_outbox_table_fk", columns: [t.organizationId, t.tableId], foreignColumns: [baserowTables.organizationId, baserowTables.id] }).onDelete("cascade"),
]);

export type BaserowConflictKind =
  | "field" | "identity" | "copied_row" | "unauthorized_row" | "duplicate" | "remote_delete" | "invalid_value" | "remote_newer";

/** What the sync could not settle on its own, or settled by a rule a person may want to see (Sync health). */
export const baserowSyncConflicts = pgTable("baserow_sync_conflicts", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  tableId: uuid("table_id").notNull(),
  entityId: text("entity_id"),
  baserowRowId: integer("baserow_row_id"),
  field: text("field"),
  kind: text("kind").notNull().$type<BaserowConflictKind>(),
  baseValue: jsonb("base_value"),
  agentsdrValue: jsonb("agentsdr_value"),
  baserowValue: jsonb("baserow_value"),
  /** owner_agentsdr / owner_baserow / later_wins: applied; needs_person: waiting. */
  rule: text("rule").notNull().$type<"owner_agentsdr" | "owner_baserow" | "later_wins" | "needs_person">(),
  detail: text("detail"),
  status: text("status").notNull().default("open").$type<"open" | "resolved">(),
  resolution: text("resolution"),
  resolvedBy: text("resolved_by"),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("baserow_sync_conflicts_org_status_idx").on(t.organizationId, t.status, t.createdAt.desc()),
  foreignKey({ name: "baserow_sync_conflicts_table_fk", columns: [t.organizationId, t.tableId], foreignColumns: [baserowTables.organizationId, baserowTables.id] }).onDelete("cascade"),
]);

/** The shared semaphore per quota group (plan §7): a slot is held while its lease runs (scripts/create-baserow-limits-monitoring.ts). */
export const baserowRateSlots = pgTable("baserow_rate_slots", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  quotaGroupId: uuid("quota_group_id").notNull(),
  slot: integer("slot").notNull(),
  holder: text("holder"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("baserow_rate_slots_org_group_slot_uq").on(t.organizationId, t.quotaGroupId, t.slot),
  foreignKey({ name: "baserow_rate_slots_group_fk", columns: [t.organizationId, t.quotaGroupId], foreignColumns: [baserowQuotaGroups.organizationId, baserowQuotaGroups.id] }).onDelete("cascade"),
]);

/** Per synced table: where the reconciler got to (plan §3.2, Phase 8). */
export const baserowReconcileCursors = pgTable("baserow_reconcile_cursors", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  tableId: uuid("table_id").notNull(),
  /** Baserow's Updated At of the newest row taken by an incremental pass. */
  cursorAt: timestamp("cursor_at", { withTimezone: true }),
  lastIncrementalAt: timestamp("last_incremental_at", { withTimezone: true }),
  lastFullAt: timestamp("last_full_at", { withTimezone: true }),
  rowsChecked: integer("rows_checked").notNull().default(0),
  driftFound: integer("drift_found").notNull().default(0),
  lastError: text("last_error"),
  leaseHolder: text("lease_holder"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("baserow_reconcile_cursors_org_table_uq").on(t.organizationId, t.tableId),
  foreignKey({ name: "baserow_reconcile_cursors_table_fk", columns: [t.organizationId, t.tableId], foreignColumns: [baserowTables.organizationId, baserowTables.id] }).onDelete("cascade"),
]);

export type BaserowReconcileCursorRow = typeof baserowReconcileCursors.$inferSelect;
export type BaserowRowMapRow = typeof baserowRowMap.$inferSelect;
export type BaserowOutboxRow = typeof baserowSyncOutbox.$inferSelect;
export type BaserowConflictRow = typeof baserowSyncConflicts.$inferSelect;
export type BaserowConnectionRow = typeof baserowConnections.$inferSelect;
export type BaserowQuotaGroupRow = typeof baserowQuotaGroups.$inferSelect;
export type BaserowWorkspaceRow = typeof baserowWorkspaces.$inferSelect;
export type BaserowCredentialVersionRow = typeof baserowCredentialVersions.$inferSelect;
export type BaserowTableRow = typeof baserowTables.$inferSelect;
export type BaserowFieldRow = typeof baserowFields.$inferSelect;
export type BaserowSchemaMigrationRow = typeof baserowSchemaMigrations.$inferSelect;

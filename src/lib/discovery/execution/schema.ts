import { sql } from "drizzle-orm";
import { bigint, boolean, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid, type AnyPgColumn } from "drizzle-orm/pg-core";
import { organizations, users } from "@/lib/auth/schema";
import { discoveryConfigVersions } from "../schema";
import type { Candidate } from "./provider";
import type { BatchStatus, ExecutionStatus } from "./types";

const id = () => uuid("id").primaryKey().defaultRandom();
const workspace = () => uuid("organization_id").notNull();
const workspaceKey = (name: string, column: AnyPgColumn) => foreignKey({
  columns: [column], foreignColumns: [organizations.id], name: name + "_organization_id_fkey",
});
const instant = (name: string) => timestamp(name, { withTimezone: true });
const micros = (name: string) => bigint(name, { mode: "bigint" });

export const discoveryExecutions = pgTable("discovery_executions", {
  id: id(), organizationId: workspace(), campaignId: uuid("campaign_id").notNull(), revision: integer("revision").notNull(),
  requestKey: uuid("request_key").notNull(), mode: text("mode").notNull().default("fixture"),
  status: text("status").$type<ExecutionStatus>().notNull().default("queued"),
  budgetMicros: micros("budget_micros"), createdAt: instant("created_at").notNull().defaultNow(),
  updatedAt: instant("updated_at").notNull().defaultNow(),
}, (t) => [
  workspaceKey("discovery_executions", t.organizationId),
  unique("discovery_executions_organization_id_id_key").on(t.organizationId, t.id),
  unique("discovery_executions_organization_id_campaign_id_request_ke_key").on(t.organizationId, t.campaignId, t.requestKey),
  foreignKey({ columns: [t.organizationId, t.campaignId, t.revision],
    foreignColumns: [discoveryConfigVersions.organizationId, discoveryConfigVersions.campaignId, discoveryConfigVersions.revision],
    name: "discovery_executions_organization_id_campaign_id_revision_fkey" }),
  uniqueIndex("discovery_one_active_execution").on(t.campaignId)
    .where(sql`${t.status} IN ('queued','running','paused','cancelling','reconciling','failed')`),
  index("discovery_execution_history").on(t.organizationId, t.campaignId, t.createdAt.desc()),
  // scripts/add-discovery-live-mode.ts added 'live'.
  check("discovery_executions_mode_check", sql`${t.mode} IN ('fixture','live') OR (${t.mode} = 'live_recovery' AND ${t.status} = 'completed')`),
  check("discovery_executions_budget_micros_check", sql`${t.budgetMicros} >= 0`),
  check("discovery_executions_status_check", sql`${t.status} IN ('queued','running','paused','cancelling','cancelled','completed','failed','reconciling')`),
]);

export const discoveryIdentities = pgTable("discovery_identities", {
  id: id(), organizationId: workspace(), personId: uuid("person_id"), legacyCrmId: uuid("legacy_crm_id"),
  enrichmentJobId: uuid("enrichment_job_id"),
}, (t) => [
  workspaceKey("discovery_identities", t.organizationId),
  unique("discovery_identities_organization_id_id_key").on(t.organizationId, t.id),
  uniqueIndex("discovery_identity_person").on(t.organizationId, t.personId).where(sql`${t.personId} IS NOT NULL`),
  uniqueIndex("discovery_identity_legacy").on(t.organizationId, t.legacyCrmId).where(sql`${t.legacyCrmId} IS NOT NULL`),
  foreignKey({ columns: [t.organizationId, t.enrichmentJobId], foreignColumns: batchIdentityColumns(), name: "discovery_identity_job_fk" }),
]);

// Resolve the circular database reference after both table declarations are loaded.
function batchIdentityColumns(): [AnyPgColumn, AnyPgColumn] { return [discoveryBatches.organizationId, discoveryBatches.id]; }

export const discoveryIdentityKeys = pgTable("discovery_identity_keys", {
  organizationId: workspace(), keyHash: text("key_hash").notNull(), identityId: uuid("identity_id"),
  deleted: boolean("deleted").notNull().default(false),
}, (t) => [
  workspaceKey("discovery_identity_keys", t.organizationId),
  primaryKey({ columns: [t.organizationId, t.keyHash], name: "discovery_identity_keys_pkey" }),
  foreignKey({ columns: [t.organizationId, t.identityId], foreignColumns: [discoveryIdentities.organizationId, discoveryIdentities.id],
    name: "discovery_identity_keys_organization_id_identity_id_fkey" }),
  check("discovery_identity_keys_key_hash_check", sql`length(${t.keyHash}) = 64`),
  check("discovery_identity_keys_check", sql`${t.deleted} OR ${t.identityId} IS NOT NULL`),
]);

export const discoveryBatches = pgTable("discovery_batches", {
  id: id(), organizationId: workspace(), executionId: uuid("execution_id").notNull(), position: integer("position").notNull(),
  sourceRef: text("source_ref").notNull(), reference: text("reference"), candidate: jsonb("candidate").$type<Candidate>().notNull(),
  normalizedResult: jsonb("normalized_result").$type<Candidate>(),
  status: text("status").$type<BatchStatus>().notNull().default("queued"), disposition: text("disposition"),
  identityId: uuid("identity_id"), attempt: integer("attempt").notNull().default(0),
  operationVersion: integer("operation_version").notNull().default(1), leaseToken: uuid("lease_token"),
  leaseUntil: instant("lease_until"), providerRef: text("provider_ref"), estimateMicros: micros("estimate_micros"),
  heldMicros: micros("held_micros").notNull().default(BigInt(0)), settledMicros: micros("settled_micros"),
  releasedMicros: micros("released_micros").notNull().default(BigInt(0)),
}, (t) => [
  workspaceKey("discovery_batches", t.organizationId),
  unique("discovery_batches_organization_id_id_key").on(t.organizationId, t.id),
  unique("discovery_batches_execution_id_position_key").on(t.executionId, t.position),
  unique("discovery_batches_execution_id_source_ref_key").on(t.executionId, t.sourceRef),
  foreignKey({ columns: [t.organizationId, t.executionId], foreignColumns: [discoveryExecutions.organizationId, discoveryExecutions.id],
    name: "discovery_batches_organization_id_execution_id_fkey" }),
  foreignKey({ columns: [t.organizationId, t.identityId], foreignColumns: [discoveryIdentities.organizationId, discoveryIdentities.id],
    name: "discovery_batches_organization_id_identity_id_fkey" }),
  check("discovery_batches_position_check", sql`${t.position} > 0`),
  check("discovery_batches_attempt_check", sql`${t.attempt} >= 0`),
  check("discovery_batches_operation_version_check", sql`${t.operationVersion} > 0`),
  check("discovery_batches_estimate_micros_check", sql`${t.estimateMicros} >= 0`),
  check("discovery_batches_held_micros_check", sql`${t.heldMicros} >= 0`),
  check("discovery_batches_settled_micros_check", sql`${t.settledMicros} >= 0`),
  check("discovery_batches_released_micros_check", sql`${t.releasedMicros} >= 0`),
  check("discovery_batches_status_check", sql`${t.status} IN ('queued','reserved','in_flight','reconciling','completed','skipped','failed','cancelled')`),
  check("discovery_batches_check", sql`(${t.leaseToken} IS NULL) = (${t.leaseUntil} IS NULL)`),
  check("discovery_batches_check1", sql`${t.heldMicros} = 0 OR ${t.status} IN ('reserved','in_flight','reconciling')`),
]);

export const discoveryCheckpoints = pgTable("discovery_checkpoints", {
  id: bigint("id", { mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(), organizationId: workspace(),
  executionId: uuid("execution_id").notNull(), batchId: uuid("batch_id"),
  actorId: uuid("actor_id"),
  event: text("event").notNull(), details: jsonb("details").notNull().default({}), createdAt: instant("created_at").notNull().defaultNow(),
}, (t) => [
  workspaceKey("discovery_checkpoints", t.organizationId),
  foreignKey({ columns: [t.actorId], foreignColumns: [users.id], name: "discovery_checkpoints_actor_id_fkey" }).onDelete("set null"),
  index("discovery_checkpoint_history").on(t.organizationId, t.executionId, t.id.desc()),
  foreignKey({ columns: [t.organizationId, t.executionId], foreignColumns: [discoveryExecutions.organizationId, discoveryExecutions.id],
    name: "discovery_checkpoints_organization_id_execution_id_fkey" }),
  foreignKey({ columns: [t.organizationId, t.batchId], foreignColumns: [discoveryBatches.organizationId, discoveryBatches.id],
    name: "discovery_checkpoints_organization_id_batch_id_fkey" }),
]);

export const discoveryAttributions = pgTable("discovery_attributions", {
  organizationId: workspace(), executionId: uuid("execution_id").notNull(), sourceRef: text("source_ref").notNull(),
  reference: text("reference"), identityId: uuid("identity_id"), disposition: text("disposition").notNull(),
  discoveredAt: instant("discovered_at").notNull().defaultNow(),
}, (t) => [
  workspaceKey("discovery_attributions", t.organizationId),
  primaryKey({ columns: [t.organizationId, t.executionId, t.sourceRef], name: "discovery_attributions_pkey" }),
  foreignKey({ columns: [t.organizationId, t.executionId], foreignColumns: [discoveryExecutions.organizationId, discoveryExecutions.id],
    name: "discovery_attributions_organization_id_execution_id_fkey" }),
  foreignKey({ columns: [t.organizationId, t.identityId], foreignColumns: [discoveryIdentities.organizationId, discoveryIdentities.id],
    name: "discovery_attributions_organization_id_identity_id_fkey" }),
]);

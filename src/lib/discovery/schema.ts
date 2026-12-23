import { sql } from "drizzle-orm";
import { bigint, boolean, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { organizations, users } from "@/lib/auth/schema";
import type { DiscoveryConfig, DiscoveryMethod } from "./config";

export type DiscoveryApprovalStatus = "draft" | "awaiting_approval" | "approved";
export type DiscoveryPhaseStatus = "not_started" | "queued" | "running" | "paused" | "completed" | "failed" | "cancelled";

export const discoveryCampaigns = pgTable("discovery_campaigns", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  method: text("method").notNull().$type<DiscoveryMethod>(),
  name: text("name").notNull(),
  revision: integer("revision").notNull().default(1),
  approvalStatus: text("approval_status").notNull().default("draft").$type<DiscoveryApprovalStatus>(),
  approvedRevision: integer("approved_revision"),
  approvedBy: uuid("approved_by").references(() => users.id, { onDelete: "set null" }),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  discoveryStatus: text("discovery_status").notNull().default("not_started").$type<DiscoveryPhaseStatus>(),
  enrichmentStatus: text("enrichment_status").notNull().default("not_started").$type<DiscoveryPhaseStatus>(),
  synchronizationStatus: text("synchronization_status").notNull().default("not_started").$type<DiscoveryPhaseStatus>(),
  researchStatus: text("research_status").notNull().default("not_started").$type<DiscoveryPhaseStatus>(),
  // The lead pipeline (phases 2-5, src/lib/discovery/pipeline/): paused by a person, or by
  // the pipeline itself when SignalHire runs out of credits (the note says why).
  pipelinePaused: boolean("pipeline_paused").notNull().default(false),
  pipelineNote: text("pipeline_note"),
  /** Per-phase switches; a phase that is off holds its leads (missing key = on). */
  pipelinePhases: jsonb("pipeline_phases").$type<Partial<Record<"enrich" | "verify" | "research" | "sync", boolean>>>().notNull().default({}),
  /** Bumped on change; the Baserow sync's Discovery Campaigns row follows it (scripts/add-baserow-discovery-sync.ts). */
  version: bigint("version", { mode: "number" }).notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("discovery_campaigns_org_id_uq").on(t.organizationId, t.id),
  index("discovery_campaigns_org_updated_idx").on(t.organizationId, t.updatedAt, t.id),
  check("discovery_campaign_method_ck", sql`${t.method} in ('keyword','company','profile')`),
  check("discovery_campaign_approval_ck", sql`${t.approvalStatus} in ('draft','awaiting_approval','approved')
    and ((${t.approvalStatus} = 'approved' and ${t.approvedRevision} is not null and ${t.approvedRevision} = ${t.revision} and ${t.approvedAt} is not null)
    or (${t.approvalStatus} <> 'approved' and ${t.approvedRevision} is null and ${t.approvedAt} is null))`),
  check("discovery_campaign_revision_ck", sql`${t.revision} > 0`),
]);

export const discoveryConfigVersions = pgTable("discovery_config_versions", {
  organizationId: uuid("organization_id").notNull(),
  campaignId: uuid("campaign_id").notNull(),
  revision: integer("revision").notNull(),
  config: jsonb("config").notNull().$type<DiscoveryConfig>(),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.organizationId, t.campaignId, t.revision], name: "discovery_config_versions_pk" }),
  foreignKey({ columns: [t.organizationId], foreignColumns: [organizations.id], name: "discovery_config_versions_org_fk" }),
  foreignKey({ columns: [t.organizationId, t.campaignId], foreignColumns: [discoveryCampaigns.organizationId, discoveryCampaigns.id],
    name: "discovery_config_versions_campaign_fk" }),
  check("discovery_config_version_revision_ck", sql`${t.revision} > 0`),
]);

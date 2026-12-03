import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organizations } from "@/lib/auth/schema";
import type { DiscoveryEntry, SearchCriteria } from "./discovery";
import type { AgentId, WorkflowGraph, WorkflowStatus } from "./workflow";

export const agentWorkflowVersions = pgTable("agent_workflow_versions", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  agentId: text("agent_id").$type<AgentId>().notNull(),
  version: integer("version").notNull(),
  status: text("status").$type<WorkflowStatus>().notNull(),
  graph: jsonb("graph").$type<WorkflowGraph>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ name: "agent_workflow_versions_pkey", columns: [table.organizationId, table.agentId, table.version] }),
  index("agent_workflow_versions_organization_idx").on(table.organizationId),
  check("agent_workflow_versions_status_check", sql`${table.status} IN ('draft', 'published')`),
  check("agent_workflow_versions_version_check", sql`${table.version} > 0`),
  check("agent_workflow_versions_agent_check", sql`${table.agentId} IN ('first-outreach', 'follow-up', 'reply-management')`),
]);

export const leadDiscoverySearches = pgTable("lead_discovery_searches", {
  id: uuid("id").defaultRandom().primaryKey(),
  organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  kind: text("kind").$type<DiscoveryEntry["kind"]>().notNull(),
  criteria: jsonb("criteria").$type<SearchCriteria>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("lead_discovery_searches_organization_idx").on(table.organizationId, table.kind, table.createdAt),
  check("lead_discovery_searches_kind_check", sql`${table.kind} IN ('saved', 'preview')`),
]);

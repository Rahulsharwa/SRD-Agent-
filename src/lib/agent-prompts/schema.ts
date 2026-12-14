import { index, integer, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organizations, users } from "@/lib/auth/schema";
import type { AgentId } from "./config";

export const agentPromptVersions = pgTable("agent_prompt_versions", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  agent: text("agent").$type<AgentId>().notNull(),
  version: integer("version").notNull(),
  systemPrompt: text("system_prompt").notNull(),
  userPrompt: text("user_prompt").notNull(),
  summary: text("summary").notNull(),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  approvedBy: uuid("approved_by").references(() => users.id, { onDelete: "set null" }),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  publishedBy: uuid("published_by").references(() => users.id, { onDelete: "set null" }),
  publishedAt: timestamp("published_at", { withTimezone: true }),
}, (table) => [
  primaryKey({ name: "agent_prompt_versions_pkey", columns: [table.organizationId, table.agent, table.version] }),
  index("agent_prompt_versions_org_published_idx").on(table.organizationId, table.agent, table.publishedAt),
]);

export const agentPromptRuns = pgTable("agent_prompt_runs", {
  id: uuid("id").primaryKey(),
  organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  agent: text("agent").$type<AgentId>().notNull(),
  purpose: text("purpose").$type<"proposal" | "preview" | "operational" | "fixture_test">().notNull(),
  promptVersion: integer("prompt_version"),
  profileVersion: integer("profile_version"),
  model: text("model").notNull(),
  status: text("status").$type<"running" | "succeeded" | "failed">().notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
}, (table) => [index("agent_prompt_runs_org_agent_idx").on(table.organizationId, table.agent, table.startedAt)]);

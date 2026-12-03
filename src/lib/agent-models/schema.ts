import { integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organizations, users } from "@/lib/auth/schema";
import type { AgentModelConfig, AgentModelRole } from "./config";

export const agentModelVersions = pgTable("agent_model_versions", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  agent: text("agent").$type<AgentModelRole>().notNull(),
  version: integer("version").notNull(),
  settings: jsonb("settings").$type<AgentModelConfig>().notNull(),
  savedBy: uuid("saved_by").references(() => users.id, { onDelete: "set null" }),
  savedAt: timestamp("saved_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ name: "agent_model_versions_pkey", columns: [table.organizationId, table.agent, table.version] }),
]);

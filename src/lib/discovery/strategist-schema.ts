import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organizations, users } from "@/lib/auth/schema";
import { discoveryExecutions } from "./execution/schema";
import { discoveryConfigVersions } from "./schema";
import type { Coverage } from "./memory";
import type { RecommendationPayload } from "./strategist";

const org = () => uuid("organization_id").notNull().references(() => organizations.id);
const created = (name: string) => timestamp(name, { withTimezone: true }).notNull().defaultNow();
export const discoverySearchIdentities = pgTable("discovery_search_identities", {
  organizationId: org(), fingerprint: text("fingerprint").notNull(), kind: text("kind").notNull(),
  original: jsonb("original").notNull(), normalized: jsonb("normalized").notNull(),
}, (t) => [
  primaryKey({ columns: [t.organizationId, t.fingerprint], name: "discovery_search_identities_pkey" }),
  check("discovery_search_identities_fingerprint_check", sql`length(${t.fingerprint}) = 64`),
  check("discovery_search_identities_kind_check", sql`${t.kind} IN ('keyword','company')`),
]);
export const discoverySearchHistory = pgTable("discovery_search_history", {
  organizationId: org(), fingerprint: text("fingerprint").notNull(), campaignId: uuid("campaign_id").notNull(),
  revision: integer("revision").notNull(), eventKey: text("event_key").notNull(), executionId: uuid("execution_id"),
  state: text("state").notNull(), details: jsonb("details").$type<Coverage>().notNull().default({ pages: [] }),
  occurredAt: created("occurred_at"),
}, (t) => [
  primaryKey({ columns: [t.organizationId, t.fingerprint, t.campaignId, t.revision, t.eventKey], name: "discovery_search_history_pkey" }),
  foreignKey({ columns: [t.organizationId, t.fingerprint], foreignColumns: [discoverySearchIdentities.organizationId, discoverySearchIdentities.fingerprint] }),
  foreignKey({ columns: [t.organizationId, t.campaignId, t.revision],
    foreignColumns: [discoveryConfigVersions.organizationId, discoveryConfigVersions.campaignId, discoveryConfigVersions.revision],
    name: "discovery_search_history_config_fk" }),
  foreignKey({ columns: [t.organizationId, t.executionId], foreignColumns: [discoveryExecutions.organizationId, discoveryExecutions.id],
    name: "discovery_search_history_organization_id_execution_id_fkey" }),
  index("discovery_search_history_latest").on(t.organizationId, t.fingerprint, t.occurredAt.desc()),
  check("discovery_search_history_state_check", sql`${t.state} IN ('approved','partial','completed','exhausted')`),
  check("discovery_search_history_check", sql`(${t.state} = 'approved') = (${t.executionId} IS NULL)`),
]);
export const discoveryRecommendationSets = pgTable("discovery_recommendation_sets", {
  organizationId: org(), id: uuid("id").primaryKey(), campaignId: uuid("campaign_id").notNull(), revision: integer("revision").notNull(),
  promptVersion: integer("prompt_version"), profileVersion: integer("profile_version"), modelVersion: integer("model_version"),
  model: text("model").notNull(), provider: text("provider").notNull(), requestedBy: uuid("requested_by").references(() => users.id, { onDelete: "set null" }),
  payload: jsonb("payload").$type<RecommendationPayload>().notNull(), createdAt: created("created_at"),
}, (t) => [
  foreignKey({ columns: [t.organizationId, t.campaignId, t.revision],
    foreignColumns: [discoveryConfigVersions.organizationId, discoveryConfigVersions.campaignId, discoveryConfigVersions.revision],
    name: "discovery_recommendation_sets_config_fk" }),
  index("discovery_recommendation_history").on(t.organizationId, t.campaignId, t.createdAt.desc()),
]);

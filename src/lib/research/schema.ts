import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { organizations } from "@/lib/auth/schema";
import { people } from "@/lib/leads/schema";
import type { ResearchFact, ResearchReport, ResearchSource } from "./types";

/**
 * The unified research store (ADR-006 §3). One row per research subject in an
 * organization: `person:<uuid>` for People and CRM leads, researched here; or
 * `baserow:<tableRef>:<rowId>` for an imported lead, a read-only mirror of the
 * Baserow row, which stays the source of truth.
 */
export const leadResearch = pgTable("lead_research", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  subjectKey: text("subject_key").notNull(),
  personId: uuid("person_id").references(() => people.id, { onDelete: "cascade" }),
  origin: text("origin").notNull().$type<"agent" | "baserow">(),
  status: text("status").notNull().$type<"complete" | "partial" | "failed">(),
  report: jsonb("report").$type<ResearchReport | null>(),
  sources: jsonb("sources").notNull().default([]).$type<ResearchSource[]>(),
  facts: jsonb("facts").notNull().default([]).$type<ResearchFact[]>(),
  confidence: text("confidence").$type<"High" | "Medium" | "Low">(),
  confidenceScore: integer("confidence_score"),
  verification: text("verification").notNull().default("needs_review").$type<"verified" | "needs_review" | "rejected">(),
  verifiedBy: uuid("verified_by"),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  verifiedDigest: text("verified_digest"),
  verificationNotes: jsonb("verification_notes").notNull().default([]).$type<string[]>(),
  digest: text("digest").notNull(),
  emailDigest: text("email_digest"),
  emailStatus: text("email_status"),
  emailCheckedAt: timestamp("email_checked_at", { withTimezone: true }),
  researchedAt: timestamp("researched_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  model: text("model"),
  executionId: uuid("execution_id"),
  agentPromptVersion: integer("agent_prompt_version"),
  taskPromptVersion: integer("task_prompt_version"),
  profileVersion: integer("profile_version"),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("lead_research_organization_id_subject_key_key").on(t.organizationId, t.subjectKey),
  index("lead_research_person_idx").on(t.organizationId, t.personId),
  index("lead_research_review_idx").on(t.organizationId, t.verification, t.expiresAt),
]);

export type LeadResearchRow = typeof leadResearch.$inferSelect;

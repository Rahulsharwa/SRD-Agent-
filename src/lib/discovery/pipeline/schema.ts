import { sql } from "drizzle-orm";
import { bigint, check, foreignKey, index, integer, jsonb, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { organizations } from "@/lib/auth/schema";
import { people } from "@/lib/leads/schema";
import { discoveryCampaigns } from "../schema";
import type { EmailCheck, Enrichment, LeadStage, StepStatus } from "./types";

/** One person found by AI Keyword Discovery, on its way through phases 2-5.
 *  Built by scripts/create-discovery-leads.ts. */
export const discoveryLeads = pgTable("discovery_leads", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  campaignId: uuid("campaign_id").notNull(),
  executionId: uuid("execution_id"),
  personId: uuid("person_id").notNull().references(() => people.id, { onDelete: "cascade" }),
  linkedinUrl: text("linkedin_url").notNull(),
  stage: text("stage").$type<LeadStage>().notNull().default("enrich"),
  stopReason: text("stop_reason"),
  enrichStatus: text("enrich_status").$type<StepStatus>().notNull().default("pending"),
  verifyStatus: text("verify_status").$type<StepStatus>().notNull().default("pending"),
  researchStatus: text("research_status").$type<StepStatus>().notNull().default("pending"),
  syncStatus: text("sync_status").$type<StepStatus>().notNull().default("pending"),
  enrichment: jsonb("enrichment").$type<Enrichment>(),
  enrichedAt: timestamp("enriched_at", { withTimezone: true }),
  creditsLeft: integer("credits_left"),
  emailChecks: jsonb("email_checks").$type<EmailCheck[]>().notNull().default([]),
  outreachEmail: text("outreach_email"),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  researchedAt: timestamp("researched_at", { withTimezone: true }),
  crmRecordId: uuid("crm_record_id"),
  baserowRowId: integer("baserow_row_id"),
  syncedAt: timestamp("synced_at", { withTimezone: true }),
  lastError: text("last_error"),
  attempts: integer("attempts").notNull().default(0),
  /** Bumped when what Baserow shows changes (not on leases or retries); the Discovered Leads row follows it. */
  version: bigint("version", { mode: "number" }).notNull().default(1),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  foreignKey({ columns: [t.organizationId, t.campaignId], foreignColumns: [discoveryCampaigns.organizationId, discoveryCampaigns.id],
    name: "discovery_leads_campaign_fkey" }).onDelete("cascade"),
  unique("discovery_leads_person_uq").on(t.organizationId, t.campaignId, t.personId),
  check("discovery_leads_stage_ck", sql`${t.stage} IN ('enrich','verify','research','sync','done','stopped')`),
  index("discovery_leads_queue_idx").on(t.organizationId, t.campaignId, t.stage, t.nextAttemptAt, t.createdAt)
    .where(sql`${t.stage} NOT IN ('done','stopped')`),
  index("discovery_leads_campaign_idx").on(t.organizationId, t.campaignId, t.createdAt),
]);

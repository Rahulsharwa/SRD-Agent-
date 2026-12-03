import { index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { organizations, users } from "@/lib/auth/schema";
import type { EmailContent, ProviderChoice, SendingMode } from "./content";

export const initialOutreachSettings = pgTable("initial_outreach_settings", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  scope: text("scope").notNull(),
  mode: text("mode").notNull().$type<SendingMode>(),
}, (t) => [primaryKey({ columns: [t.organizationId, t.scope] })]);

export const initialResearchApprovals = pgTable("initial_research_approvals", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  leadKey: text("lead_key").notNull(),
  digest: text("digest").notNull(),
  approvedBy: uuid("approved_by").references(() => users.id, { onDelete: "set null" }),
  approvedAt: timestamp("approved_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.organizationId, t.leadKey] })]);

export type InitialStatus = "draft" | "approved" | "rejected" | "sending" | "accepted" | "delivered" | "bounced" | "failed" | "uncertain";
export const initialEmails = pgTable("initial_outreach_emails", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  leadKey: text("lead_key").notNull(),
  version: integer("version").notNull(),
  researchDigest: text("research_digest").notNull(),
  recipient: text("recipient").notNull(),
  content: jsonb("content").notNull().$type<EmailContent>(),
  choice: jsonb("choice").notNull().$type<ProviderChoice>(),
  sender: text("sender").notNull(),
  campaignId: uuid("campaign_id"),
  status: text("status").notNull().$type<InitialStatus>().default("draft"),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  approvedBy: uuid("approved_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  attemptedAt: timestamp("attempted_at", { withTimezone: true }),
  finalContent: jsonb("final_content").$type<EmailContent>(),
  providerId: text("provider_id"),
  messageId: text("message_id"),
  threadId: text("thread_id"),
  providerStatus: text("provider_status"),
  providerCreatedAt: text("provider_created_at"),
  encryptedReceipt: text("encrypted_receipt"),
  syncedAt: timestamp("synced_at", { withTimezone: true }),
}, (t) => [
  uniqueIndex("initial_outreach_lead_version_uq").on(t.organizationId, t.leadKey, t.version),
  uniqueIndex("initial_outreach_recipient_send_uq").on(t.organizationId, t.recipient)
    .where(sql`${t.status} IN ('sending', 'accepted', 'delivered', 'bounced', 'uncertain', 'failed')`),
  uniqueIndex("initial_outreach_lead_send_uq").on(t.organizationId, t.leadKey)
    .where(sql`${t.status} IN ('sending', 'accepted', 'delivered', 'bounced', 'uncertain', 'failed')`),
  index("initial_outreach_provider_id_idx").on(t.organizationId, t.providerId),
]);

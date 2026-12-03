import { sql } from "drizzle-orm";
import { jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { organizations } from "@/lib/auth/schema";
import { crmRecords } from "@/lib/crm/schema";
import type { SchedulingProvider } from "./policy";

export type Slot = { start: string; end: string };
export const meetingProposals = pgTable("meeting_proposals", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  recordId: uuid("record_id").notNull().references(() => crmRecords.id, { onDelete: "cascade" }),
  enrollmentId: uuid("enrollment_id"),
  provider: text("provider").notNull().$type<SchedulingProvider>(),
  target: text("target").notNull(),
  email: text("email").notNull(),
  timezone: text("timezone").notNull(),
  slots: jsonb("slots").$type<Slot[]>().notNull(),
  selected: jsonb("selected").$type<Slot>(),
  status: text("status").notNull().$type<"proposed" | "link" | "submitting" | "uncertain" | "booked" | "closed">(),
  confirmedBy: text("confirmed_by"),
  providerUid: text("provider_uid"),
  lastError: text("last_error"),
  crmSync: text("crm_sync"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  uniqueIndex("meeting_proposals_pending_uq").on(table.organizationId, table.recordId)
    .where(sql`${table.status} IN ('proposed', 'link', 'submitting', 'uncertain', 'booked')`),
]);

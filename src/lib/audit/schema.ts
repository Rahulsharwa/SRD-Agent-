import { index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organizations } from "@/lib/auth/schema";

/**
 * Who changed what (plan §3.8): every suppression change now; credential
 * changes, conflict resolutions and deletions as later phases add them.
 * Created by scripts/create-identity-suppression-tables.ts. Append-only in
 * practice: written through recordAudit (events.ts), never updated.
 */
export const auditEvents = pgTable("audit_events", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  actor: text("actor"),
  action: text("action").notNull(),
  targetType: text("target_type").notNull(),
  targetId: text("target_id"),
  details: jsonb("details").notNull().default({}).$type<Record<string, unknown>>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("audit_events_org_created_idx").on(t.organizationId, t.createdAt),
  index("audit_events_org_target_idx").on(t.organizationId, t.targetType, t.targetId),
]);

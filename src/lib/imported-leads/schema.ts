import { bigint, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organizations } from "@/lib/auth/schema";

export const importedLeadVerifications = pgTable("imported_lead_verifications", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  origin: text("origin").notNull(),
  tableId: bigint("table_id", { mode: "number" }).notNull(),
  rowId: bigint("row_id", { mode: "number" }).notNull(),
  emailDigest: text("email_digest").notNull(),
  status: text("status").notNull(),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ name: "imported_lead_verifications_pkey", columns: [t.organizationId, t.origin, t.tableId, t.rowId] })]);

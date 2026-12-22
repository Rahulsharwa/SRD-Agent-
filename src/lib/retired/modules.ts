import { jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organizations } from "@/lib/auth/schema";

/**
 * Which optional modules each organization shows (the retired Settings → Modules switch; docs/cleanup-plan.md).
 * One row per organization; `modules` holds only the switches it has set, so
 * a missing row or key means the module's default (off).
 */
export const organizationModules = pgTable("organization_modules", {
  organizationId: uuid("organization_id")
    .primaryKey()
    .references(() => organizations.id),
  modules: jsonb("modules").$type<Record<string, boolean>>().notNull().default({}),
  updatedBy: text("updated_by"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

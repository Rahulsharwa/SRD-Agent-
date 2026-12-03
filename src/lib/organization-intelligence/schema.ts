import { sql } from "drizzle-orm";
import { check, integer, jsonb, pgTable, primaryKey, timestamp, uuid } from "drizzle-orm/pg-core";
import { organizations, users } from "@/lib/auth/schema";
import type { OrganizationProfile } from "./profile";

export const organizationProfileVersions = pgTable("organization_profile_versions", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  profile: jsonb("profile").$type<OrganizationProfile>().notNull(),
  approvedBy: uuid("approved_by").references(() => users.id, { onDelete: "set null" }),
  approvedAt: timestamp("approved_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ name: "organization_profile_versions_pkey", columns: [table.organizationId, table.version] }),
  check("organization_profile_versions_version_check", sql`${table.version} > 0`),
]);

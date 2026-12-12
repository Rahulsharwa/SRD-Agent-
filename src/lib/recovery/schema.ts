import { sql } from "drizzle-orm";
import { jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

/**
 * A platform-wide hold on everything outbound after a database restore
 * (docs/baserow-cloud/plan.md §8; scripts/create-recovery-offboarding-tables.ts).
 * Open while `releasedAt` is null; at most one is open. Not scoped: GLOBAL in
 * src/lib/tenancy/registry.ts.
 */
export const recoveryHolds = pgTable("recovery_holds", {
  id: uuid("id").primaryKey().defaultRandom(),
  reason: text("reason").notNull(),
  /** The time the database was restored to; the recovery run reads providers from here. */
  restorePoint: timestamp("restore_point", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  createdBy: text("created_by"),
  releasedAt: timestamp("released_at", { withTimezone: true }),
  releasedBy: text("released_by"),
  /** The recovery run's report (counts, ids; no message content). */
  report: jsonb("report").$type<Record<string, unknown> | null>(),
}, () => [uniqueIndex("recovery_holds_one_open_uq").on(sql`(true)`).where(sql`released_at IS NULL`)]);

export type RecoveryHoldRow = typeof recoveryHolds.$inferSelect;

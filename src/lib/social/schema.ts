import { sql } from "drizzle-orm";
import { boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { organizations } from "@/lib/auth/schema";
import type { DispatchStatus, Metric, ReviewStatus, ScheduleSettings, SocialPlatform } from "./contract";
import type { FieldMapping, MappingCheck } from "./mapping";
import type { DispatchSnapshot } from "./publishing";
import type { RowFilter } from "./rowFilter";

/**
 * Social Media execution state (src/lib/social/, docs/social-media.md).
 * Built by scripts/create-social-media-tables.ts; every table is scoped by
 * organization_id (src/lib/tenancy/registry.ts).
 *
 * Ownership: Baserow holds the content and receives approval and status
 * updates; PostgreSQL holds what must never be lost or repeated — reviews
 * bound to a content revision, dispatches and their idempotency keys, the
 * Baserow outbox, webhook events and analytics snapshots. Credentials are
 * not here: they are encrypted in grid_providers / grid_provider_credentials
 * (keys `social-baserow`, `social-zernio`; settings.server.ts).
 */

const org = () => uuid("organization_id").notNull().references(() => organizations.id);
const stamp = (name: string) => timestamp(name, { withTimezone: true });

/** One row per organization: which table, how it is mapped, the posting schedule, the Zernio profile. */
export const socialSettings = pgTable("social_settings", {
  organizationId: org().primaryKey(),
  baserowTableId: integer("baserow_table_id"),
  mapping: jsonb("mapping").$type<FieldMapping>(),
  /** The last validation of `mapping` against the live table (mapping.ts validateMapping). */
  mappingCheck: jsonb("mapping_check").$type<MappingCheck & { checkedAt: string }>(),
  /** Which content rows to work with: Baserow filters and a limit (rowFilter.ts). NULL = every row. scripts/add-social-row-filter.ts */
  rowFilter: jsonb("row_filter").$type<RowFilter>(),
  /** True only after a validation found every review field writable. Writes to Baserow wait on it. */
  writesEnabled: boolean("writes_enabled").notNull().default(false),
  schedule: jsonb("schedule").$type<ScheduleSettings>(),
  zernioProfileId: text("zernio_profile_id"),
  updatedBy: text("updated_by"),
  updatedAt: stamp("updated_at").notNull().defaultNow(),
});

/** Zernio-authorized social accounts the organization can publish to. */
export const socialAccounts = pgTable("social_accounts", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: org(),
  platform: text("platform").notNull().$type<SocialPlatform>(),
  zernioAccountId: text("zernio_account_id").notNull(),
  zernioProfileId: text("zernio_profile_id"),
  username: text("username"),
  displayName: text("display_name"),
  status: text("status").notNull().default("unknown").$type<"active" | "needs_reconnect" | "error" | "disconnected" | "unknown">(),
  /** The account a new dispatch for this platform goes to unless the reviewer picks another. */
  isDefault: boolean("is_default").notNull().default(false),
  lastCheckedAt: stamp("last_checked_at"),
  lastCheckMessage: text("last_check_message"),
  connectedAt: stamp("connected_at").notNull().defaultNow(),
  disconnectedAt: stamp("disconnected_at"),
  updatedAt: stamp("updated_at").notNull().defaultNow(),
}, (t) => [
  uniqueIndex("social_accounts_org_zernio_uq").on(t.organizationId, t.zernioAccountId),
  uniqueIndex("social_accounts_org_default_uq").on(t.organizationId, t.platform).where(sql`${t.isDefault} AND ${t.disconnectedAt} IS NULL`),
]);

/** The review of one content row, bound to the content revision it saw. */
export const socialReviews = pgTable("social_reviews", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: org(),
  tableId: integer("table_id").notNull(),
  recordId: integer("record_id").notNull(),
  status: text("status").notNull().$type<ReviewStatus>(),
  /** mapping.ts contentRevision of the row when it was reviewed. */
  revision: text("revision").notNull(),
  feedback: text("feedback"),
  reviewerUserId: text("reviewer_user_id"),
  reviewerName: text("reviewer_name"),
  reviewedAt: stamp("reviewed_at"),
  /** When AgentSDR noticed the content had changed since the review. */
  contentUpdatedAt: stamp("content_updated_at"),
  /** True while an approval stands withdrawn because the content changed. */
  invalidated: boolean("invalidated").notNull().default(false),
  updatedAt: stamp("updated_at").notNull().defaultNow(),
}, (t) => [uniqueIndex("social_reviews_org_record_uq").on(t.organizationId, t.tableId, t.recordId)]);

/** One (content item, platform, account): the unit that is scheduled, published, retried and measured. */
export const socialDispatches = pgTable("social_dispatches", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: org(),
  tableId: integer("table_id").notNull(),
  recordId: integer("record_id").notNull(),
  assetId: text("asset_id").notNull(),
  platform: text("platform").notNull().$type<SocialPlatform>(),
  socialAccountId: uuid("social_account_id").notNull().references(() => socialAccounts.id),
  status: text("status").notNull().$type<DispatchStatus>(),
  /** The approved revision this dispatch publishes, and exactly what it publishes. */
  revision: text("revision").notNull(),
  snapshot: jsonb("snapshot").$type<DispatchSnapshot>().notNull(),
  approvedAt: stamp("approved_at"),
  scheduledFor: stamp("scheduled_for"),
  /** Sent as Idempotency-Key on every create of this revision; renewed only with a new revision. */
  idempotencyKey: uuid("idempotency_key").notNull().defaultRandom(),
  firstAttemptAt: stamp("first_attempt_at"),
  zernioPostId: text("zernio_post_id"),
  platformPostId: text("platform_post_id"),
  postUrl: text("post_url"),
  publishedAt: stamp("published_at"),
  lastError: text("last_error"),
  lastErrorCategory: text("last_error_category"),
  lastFailureDefinitive: boolean("last_failure_definitive").notNull().default(false),
  retryCount: integer("retry_count").notNull().default(0),
  attemptCount: integer("attempt_count").notNull().default(0),
  lastAttemptAt: stamp("last_attempt_at"),
  nextAttemptAt: stamp("next_attempt_at"),
  /** A publishing claim older than this is settled by the reconciler. */
  lockedUntil: stamp("locked_until"),
  /** The mirrored row in the Baserow dispatch table, once created. */
  baserowRowId: integer("baserow_row_id"),
  createdAt: stamp("created_at").notNull().defaultNow(),
  updatedAt: stamp("updated_at").notNull().defaultNow(),
}, (t) => [
  uniqueIndex("social_dispatches_combo_uq").on(t.organizationId, t.tableId, t.recordId, t.platform, t.socialAccountId),
  // The slot reservation: one live post per account per slot.
  uniqueIndex("social_dispatches_account_slot_uq").on(t.organizationId, t.socialAccountId, t.scheduledFor).where(sql`${t.status} IN ('scheduled', 'publishing')`),
  uniqueIndex("social_dispatches_org_post_uq").on(t.organizationId, t.zernioPostId).where(sql`${t.zernioPostId} IS NOT NULL`),
  index("social_dispatches_due_idx").on(t.organizationId, t.status, t.scheduledFor),
]);

/**
 * Baserow writes waiting to happen. One pending row per target: it says
 * "push the current state of this review / dispatch", so a burst of changes
 * collapses into one write and an outage only delays it. Read at send time,
 * never from a stale payload.
 */
export const socialOutbox = pgTable("social_outbox", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: org(),
  kind: text("kind").notNull().$type<"review" | "dispatch">(),
  /** review: "<tableId>:<recordId>"; dispatch: the dispatch id. */
  target: text("target").notNull(),
  status: text("status").notNull().default("pending").$type<"pending" | "done" | "dead">(),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: stamp("next_attempt_at").notNull().defaultNow(),
  lastError: text("last_error"),
  createdAt: stamp("created_at").notNull().defaultNow(),
  doneAt: stamp("done_at"),
}, (t) => [
  uniqueIndex("social_outbox_pending_uq").on(t.organizationId, t.kind, t.target).where(sql`${t.status} = 'pending'`),
  index("social_outbox_due_idx").on(t.organizationId, t.status, t.nextAttemptAt),
]);

/** Verified Zernio webhook deliveries, deduplicated on the provider's event id, processed after the response. */
export const socialWebhookEvents = pgTable("social_webhook_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: org(),
  providerEventId: text("provider_event_id").notNull(),
  event: text("event").notNull(),
  payload: jsonb("payload").notNull(),
  status: text("status").notNull().default("received").$type<"received" | "processed" | "ignored" | "failed">(),
  attempts: integer("attempts").notNull().default(0),
  error: text("error"),
  receivedAt: stamp("received_at").notNull().defaultNow(),
  processedAt: stamp("processed_at"),
}, (t) => [uniqueIndex("social_webhook_events_org_event_uq").on(t.organizationId, t.providerEventId)]);

/** A point-in-time copy of a published dispatch's metrics. */
export const socialAnalyticsSnapshots = pgTable("social_analytics_snapshots", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: org(),
  dispatchId: uuid("dispatch_id").notNull().references(() => socialDispatches.id),
  socialAccountId: uuid("social_account_id").notNull().references(() => socialAccounts.id),
  tableId: integer("table_id").notNull(),
  recordId: integer("record_id").notNull(),
  platform: text("platform").notNull().$type<SocialPlatform>(),
  zernioPostId: text("zernio_post_id").notNull(),
  platformPostId: text("platform_post_id"),
  metrics: jsonb("metrics").$type<Record<Metric, number | null>>().notNull(),
  unavailable: jsonb("unavailable").$type<Metric[]>().notNull(),
  providerSyncedAt: stamp("provider_synced_at"),
  raw: jsonb("raw"),
  fetchedAt: stamp("fetched_at").notNull().defaultNow(),
}, (t) => [index("social_analytics_org_dispatch_idx").on(t.organizationId, t.dispatchId, t.fetchedAt)]);

export type SocialDispatchRow = typeof socialDispatches.$inferSelect;
export type SocialAccountRow = typeof socialAccounts.$inferSelect;
export type SocialReviewRow = typeof socialReviews.$inferSelect;

import { bigint, boolean, date, index, integer, jsonb, numeric, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { organizations } from "@/lib/auth/schema";
import { outreachCampaigns, outreachEmails } from "@/lib/outreach/schema";

/**
 * Analytics (docs/baserow-cloud/plan.md §3.7; scripts/create-analytics-tables.ts).
 * Every roll-up here is rebuilt from its sources by src/lib/analytics/metrics.server.ts.
 */

export type EmailEventType = "delivered" | "opened" | "clicked" | "bounced" | "complained" | "unsubscribed" | "replied";
export type AnalyticsChannel = "email" | "linkedin" | "whatsapp" | "calling" | "social";

/** One provider event; (organization, provider, provider event id) unique, so a redelivery adds nothing. */
export const emailEvents = pgTable("email_events", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  emailId: uuid("email_id").notNull().references(() => outreachEmails.id, { onDelete: "cascade" }),
  campaignId: uuid("campaign_id").notNull(),
  channel: text("channel").notNull().default("email").$type<AnalyticsChannel>(),
  provider: text("provider").notNull(),
  providerEventId: text("provider_event_id").notNull(),
  type: text("type").notNull().$type<EmailEventType>(),
  /** Flagged by the provider as an automated open (security scanner, image proxy); counted, not dropped. */
  machine: boolean("machine").notNull().default(false),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
}, (t) => [
  uniqueIndex("email_events_org_provider_event_uq").on(t.organizationId, t.provider, t.providerEventId),
  index("email_events_org_campaign_occurred_idx").on(t.organizationId, t.campaignId, t.occurredAt),
  index("email_events_email_idx").on(t.emailId),
]);

/** One row per email; "first … at" only ever moves earlier. */
export const emailEngagement = pgTable("email_engagement", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  emailId: uuid("email_id").primaryKey().references(() => outreachEmails.id, { onDelete: "cascade" }),
  campaignId: uuid("campaign_id").notNull(),
  firstDeliveredAt: timestamp("first_delivered_at", { withTimezone: true }),
  firstOpenedAt: timestamp("first_opened_at", { withTimezone: true }),
  firstClickedAt: timestamp("first_clicked_at", { withTimezone: true }),
  firstRepliedAt: timestamp("first_replied_at", { withTimezone: true }),
  openCount: integer("open_count").notNull().default(0),
  clickCount: integer("click_count").notNull().default(0),
  machineOpenCount: integer("machine_open_count").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("email_engagement_org_email_uq").on(t.organizationId, t.emailId),
  index("email_engagement_org_campaign_idx").on(t.organizationId, t.campaignId),
]);

/** (organization, campaign, channel, day in the organization's time zone) unique. */
export const campaignDailyMetrics = pgTable("campaign_daily_metrics", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  campaignId: uuid("campaign_id").notNull().references(() => outreachCampaigns.id, { onDelete: "cascade" }),
  channel: text("channel").notNull().default("email").$type<AnalyticsChannel>(),
  day: date("day").notNull(),
  sent: integer("sent").notNull().default(0),
  delivered: integer("delivered").notNull().default(0),
  uniqueOpens: integer("unique_opens").notNull().default(0),
  uniqueClicks: integer("unique_clicks").notNull().default(0),
  replies: integer("replies").notNull().default(0),
  positiveReplies: integer("positive_replies").notNull().default(0),
  bounces: integer("bounces").notNull().default(0),
  unsubscribes: integer("unsubscribes").notNull().default(0),
  meetings: integer("meetings").notNull().default(0),
  version: bigint("version", { mode: "number" }).notNull().default(1),
  computedAt: timestamp("computed_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("campaign_daily_metrics_org_campaign_channel_day_uq").on(t.organizationId, t.campaignId, t.channel, t.day),
  index("campaign_daily_metrics_org_day_idx").on(t.organizationId, t.day),
]);

/** api_usage_events per (day, provider, action). */
export const apiUsageDaily = pgTable("api_usage_daily", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  day: date("day").notNull(),
  provider: text("provider").notNull(),
  action: text("action").notNull(),
  requests: integer("requests").notNull().default(0),
  errors: integer("errors").notNull().default(0),
  costUsd: numeric("cost_usd", { precision: 20, scale: 6 }).notNull().default("0"),
  version: bigint("version", { mode: "number" }).notNull().default(1),
  computedAt: timestamp("computed_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("api_usage_daily_org_day_provider_action_uq").on(t.organizationId, t.day, t.provider, t.action)]);

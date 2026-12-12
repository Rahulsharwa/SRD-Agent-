import { pgTable, text, numeric, bigint, boolean } from "drizzle-orm/pg-core";

// Brand qualification pipeline tables (campaigns, targeted_domains, qualification_jobs).
export * from "./qualification/schema";

// Canonical CRM workflow, classification, sequence, and conversation tables.
export * from "./crm/schema";

// Master Inbox and inbound-delivery diagnostics.
export * from "./inbox/schema";

// Outreach sending tables (mailboxes, campaigns, leads, emails, suppression list).
export * from "./outreach/schema";

// Enrichment grid tables (grid_tables, grid_columns, grid_rows, grid_jobs, ...).
export * from "./grid/schema";

// WhatsApp calls placed from the app and their recordings (call_sessions).
export * from "./calls/schema";

// WhatsApp messaging through Unipile: linked numbers, chats, messages.
export * from "./whatsapp/schema";

// Sending rules per organization and channel (src/lib/channels/rules.ts).
export * from "./channels/schema";

// The in-process scheduler's slot claims (src/lib/scheduler/), platform-wide.
export * from "./scheduler/schema";

// API keys for the public API (/api/v1/*, src/lib/publicApi/).
export * from "./publicApi/schema";

// Social Media approval, publishing and analytics (src/lib/social/).
export * from "./social/schema";

// Baserow connections, quota groups, workspace assignments (src/lib/baserow/).
export * from "./baserow/schema";
export * from "./monitoring/schema";
// Analytics: email events and engagement, daily campaign metrics, API usage roll-ups (src/lib/analytics/).
export * from "./analytics/schema";
// Audit trail (audit_events)
export * from "./audit/schema";

// Optional modules each organization shows (src/lib/modules/).
export * from "./modules/schema";
export * from "./v2/schema";
export * from "./organization-intelligence/schema";
export * from "./api-usage/schema";
export * from "./agent-models/schema";
export * from "./agent-prompts/schema";
export * from "./imported-leads/schema";
export * from "./initial-outreach/schema";
export * from "./research/schema";

// Better Auth: users, sessions, accounts, verifications, organizations,
// members, invitations, teams, team_members.
export * from "./auth/schema";

// The lead database (people, companies, entity_columns, import_runs, and
// lead_identities / lead_duplicate_reviews, kept in step by triggers on people).
//
// These tables are deliberately NOT in OWNED_TABLES: people/companies gain
// columns at runtime, so the definitions here are structurally incomplete by
// design and drizzle-kit must never diff them. See src/lib/leads/schema.ts.
export * from "./leads/schema";

export const domains = pgTable("domains", {
  domain: text("domain").primaryKey(),
  merchantName: text("merchant_name"),
  title: text("title"),
  categories: text("categories"),
  countryCode: text("country_code"),
  annualSales: numeric("annual_sales"),
  estimatedYearlySales: text("estimated_yearly_sales"),
  estimatedMonthlySales: text("estimated_monthly_sales"),
  rank: bigint("rank", { mode: "number" }),
  platformRank: bigint("platform_rank", { mode: "number" }),
  platform: text("platform"),
  employeeCount: bigint("employee_count", { mode: "number" }),
  region: text("region"),
  subregion: text("subregion"),
  city: text("city"),
  state: text("state"),
  status: text("status"),
  description: text("description"),
  domainUrl: text("domain_url"),
  combinedFollowers: bigint("combined_followers", { mode: "number" }),
  combinedReviews: bigint("combined_reviews", { mode: "number" }),
  productsSold: bigint("products_sold", { mode: "number" }),
  installedAppsCount: bigint("installed_apps_count", { mode: "number" }),
  created: text("created"),
  currency: text("currency"),
  languageCode: text("language_code"),
  headless: boolean("headless"),
  tags: text("tags"),
});

export const cleanDomains = pgTable("clean_domains", {
  domain: text("domain").primaryKey(),
  merchantName: text("merchant_name"),
  platform: text("platform"),
  rank: bigint("rank", { mode: "number" }),
  countryCode: text("country_code"),
  annualSales: numeric("annual_sales"),
  categories: text("categories"),
  c1: text("c1"),
  c2: text("c2"),
  c3: text("c3"),
  installedApps: text("installed_apps"),
  installedAppsNames: text("installed_apps_names"),
  installedAppsArray: text("installed_apps_array").array(),
  emails: text("emails"),
  phones: text("phones"),
});

export * from "./outreach/emailit/schema";

export * from "./scheduling/schema";

export * from "./discovery/schema";
export * from "./discovery/strategist-schema";
export * from "./discovery/execution/schema";
export * from "./discovery/pipeline/schema";
// Recovery hold after a database restore (src/lib/recovery/), platform-wide.
export * from "./recovery/schema";
// Organization deletion jobs and their evidence (src/lib/offboarding/), platform-wide.
export * from "./offboarding/schema";

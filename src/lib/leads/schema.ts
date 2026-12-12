import {
  bigint,
  pgTable,
  uuid,
  text,
  jsonb,
  boolean,
  timestamp,
  doublePrecision,
  uniqueIndex,
  index,
  integer,
  unique,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { gridTables } from "@/lib/grid/schema";
import type { LeadColumnType, LeadEntity, LeadPgType } from "./types";
import { organizations } from "@/lib/auth/schema";

/**
 * The lead database — one People table and one Companies table, shared by
 * every campaign on both channels.
 *
 * Created by scripts/create-lead-tables.ts.
 *
 * ---------------------------------------------------------------------------
 * THESE TABLES ARE NOT IN OWNED_TABLES, AND MUST NOT BE ADDED TO IT
 * ---------------------------------------------------------------------------
 * They are hand-maintained through scripts/, like the LinkedIn tables. Custom
 * fields no longer add physical columns: their values are keys in the `custom`
 * jsonb and their definitions are per-organization rows in `entity_columns`
 * (src/lib/leads/columns.ts). Every table here is scoped by organization_id.
 */

/**
 * A company. Identity is the normalized domain — the one field an enriched
 * list reliably carries, and the only one that survives a company rename.
 */
export const companies = pgTable(
  "companies",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    /** normalizeDomainForTargeting(); the identity key. */
    domain: text("domain").notNull(),
    name: text("name"),
    linkedinUrl: text("linkedin_url"),
    /**
     * Import columns the user chose not to map. Kept rather than dropped, so a
     * mis-mapped import is recoverable without re-uploading the file — and so
     * a column can be "promoted" later by mapping it on the next import.
     */
    custom: jsonb("custom").$type<Record<string, unknown>>().notNull().default({}),
    raw: jsonb("raw").$type<Record<string, unknown>>().notNull().default({}),
    /** grid:<tableId> | import:<runId> | manual */
    source: text("source").notNull(),
    /** Bumped by a trigger on every change; the Baserow sync's ordering (scripts/create-baserow-sync-tables.ts). */
    version: bigint("version", { mode: "number" }).notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("companies_org_domain_uq").on(t.organizationId, t.domain),
    index("companies_organization_idx").on(t.organizationId), index("companies_name_idx").on(t.name)],
);

/**
 * A person.
 *
 * `companyId` is NULLABLE on purpose: a person imported from a LinkedIn list
 * usually has no resolvable domain, and a person with no company is still a
 * person worth storing. Requiring it would mean inventing placeholder
 * companies, which poisons every company-level count.
 */
export const people = pgTable(
  "people",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email"),
    /**
     * The bare slug ("janedoe42"), never a full URL — the format
     * "Lead".linkedinUrl already uses on 100% of its 18k rows. Normalized by
     * normalizeLinkedinSlug() in ./identity.
     */
    linkedinUrl: text("linkedin_url"),
    firstName: text("first_name"),
    lastName: text("last_name"),
    fullName: text("full_name"),
    title: text("title"),
    /**
     * The LinkedIn profile picture, as a signed media.licdn.com URL. Stored on
     * the person rather than the campaign Lead so the CRM and the people
     * table can show it without crossing into the LinkedIn schema.
     */
    profilePictureUrl: text("profile_picture_url"),
    /**
     * E.164 ("+919876543210"), normalized by normalizePhone() in
     * @/lib/calls/phone. What the Call button dials on WhatsApp.
     * scripts/add-people-phone.ts added it.
     */
    phone: text("phone"),
    companyId: uuid("company_id").references(() => companies.id, { onDelete: "set null" }),
    custom: jsonb("custom").$type<Record<string, unknown>>().notNull().default({}),
    raw: jsonb("raw").$type<Record<string, unknown>>().notNull().default({}),
    source: text("source").notNull(),
    /** Bumped by a trigger on every change; the Baserow sync's ordering (scripts/create-baserow-sync-tables.ts). */
    version: bigint("version", { mode: "number" }).notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("people_org_email_uq")
      .on(t.organizationId, sql`lower(${t.email})`)
      .where(sql`${t.email} IS NOT NULL`),
    uniqueIndex("people_org_linkedin_url_uq")
      .on(t.organizationId, t.linkedinUrl)
      .where(sql`${t.linkedinUrl} IS NOT NULL`),
    index("people_organization_idx").on(t.organizationId),
    index("people_company_idx").on(t.companyId),
    index("people_created_idx").on(t.createdAt),
  ],
  // The two partial unique indexes (people_email_uq, people_linkedin_url_uq)
  // are created in scripts/create-lead-tables.ts. Drizzle cannot express a
  // partial index here, and they must be partial: a person identified by slug
  // has a NULL email, and NULLs would collide under a plain UNIQUE.
);

/**
 * The custom-field registry — one per organization (core rows included,
 * created lazily). NOT storage: values live in people.custom /
 * companies.custom under `key`. It is the allowlist a key must match before
 * it is filtered or sorted on. See ./columns.ts.
 */
export const entityColumns = pgTable(
  "entity_columns",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    entity: text("entity").notNull().$type<LeadEntity>(),
    /**
     * The PHYSICAL Postgres column name. Generated from the label, never
     * user-supplied, and never changed after creation — which is what makes a
     * rename free. User columns are prefixed `x_`; see ./types.ts.
     */
    key: text("key").notNull(),
    /** Display label. Renaming touches this row and runs zero DDL. */
    name: text("name").notNull(),
    /** UI type, shared vocabulary with the grid's StaticColumnType. */
    type: text("type").notNull().$type<LeadColumnType>(),
    /** Physical type used in the ALTER TABLE. Restricted set — see ./types.ts. */
    pgType: text("pg_type").notNull().$type<LeadPgType>(),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    /** Core columns ship with the table; they cannot be dropped or retyped. */
    isCore: boolean("is_core").notNull().default(false),
    /** Fractional index, so reordering touches one row. */
    position: doublePrecision("position").notNull(),
    /**
     * Soft delete. The column vanishes from the UI, the mapping catalog and
     * queries but keeps its data; a physical DROP COLUMN is a separate,
     * explicitly confirmed act, because DROP is not recoverable.
     */
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("entity_columns_organization_idx").on(t.organizationId),
    uniqueIndex("entity_columns_org_entity_key_uq").on(t.organizationId, t.entity, t.key),
    index("entity_columns_entity_pos_idx").on(t.entity, t.position),
  ],
);

/**
 * One import. Storing the exact mapping means re-importing the same list is a
 * single click, and a bad import is diagnosable after the fact rather than
 * being reconstructed from the resulting rows.
 */
export const importRuns = pgTable(
  "import_runs",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    /** grid | file | api (the public API, src/lib/publicApi/) */
    source: text("source").notNull().$type<"grid" | "file" | "api">(),
    gridTableId: uuid("grid_table_id").references(() => gridTables.id, { onDelete: "set null" }),
    filename: text("filename"),
    /** database | campaign */
    destination: text("destination").notNull().$type<"database" | "campaign">(),
    /** UUID for email campaigns, cuid/text for LinkedIn campaigns. */
    destinationCampaignId: text("destination_campaign_id"),
    mapping: jsonb("mapping").$type<unknown>().notNull(),
    stats: jsonb("stats").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // Background imports (scripts/create-lead-lists-imports.ts). Rows written before them are `completed`.
    status: text("status").notNull().default("completed").$type<ImportRunStatus>(),
    targetKey: text("target_key").notNull().default("leads").$type<ImportTargetKey>(),
    targetListId: uuid("target_list_id"),
    totalRows: integer("total_rows").notNull().default(0),
    processed: integer("processed").notNull().default(0),
    inserted: integer("inserted").notNull().default(0),
    /** Rows that matched a record already in AgentSDR (merged into it, nothing new created). */
    duplicates: integer("duplicates").notNull().default(0),
    invalid: integer("invalid").notNull().default(0),
    review: integer("review").notNull().default(0),
    fileHash: text("file_hash"),
    fileSize: integer("file_size"),
    headers: jsonb("headers").$type<string[]>(),
    /** Skipped rows (row number, reason), the first few hundred. */
    report: jsonb("report").$type<ImportReport>(),
    error: text("error"),
    createdBy: text("created_by"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    version: bigint("version", { mode: "number" }).notNull().default(1),
  },
  (t) => [index("import_runs_organization_idx").on(t.organizationId), index("import_runs_created_idx").on(t.createdAt)],
);

/**
 * Every identity a person has, kept in step by database triggers on people
 * and companies (scripts/create-identity-suppression-tables.ts), so any
 * writer maintains it in the person's own transaction. Email and LinkedIn
 * values are unique per organization; name + company ("<name>|<company>")
 * is not — it is what duplicate reviews are made from. Never written from
 * application code.
 */
export const leadIdentities = pgTable(
  "lead_identities",
  {
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id").notNull().references(() => people.id, { onDelete: "cascade" }),
    type: text("type").notNull().$type<"email" | "linkedin" | "name_company">(),
    value: text("value").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("lead_identities_org_type_value_uq").on(t.organizationId, t.type, t.value).where(sql`type IN ('email', 'linkedin')`),
    index("lead_identities_org_type_value_idx").on(t.organizationId, t.type, t.value),
    index("lead_identities_person_idx").on(t.personId),
  ],
);

export type DuplicateReviewReason = "same_name_company" | "same_email" | "same_linkedin";
export type DuplicateReviewStatus = "open" | "not_duplicate" | "duplicate";

/** A person whose identity another person already holds. Opened by the identity triggers; resolved by a person. */
export const leadDuplicateReviews = pgTable(
  "lead_duplicate_reviews",
  {
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id").notNull().references(() => people.id, { onDelete: "cascade" }),
    matchedPersonIds: uuid("matched_person_ids").array().notNull(),
    reason: text("reason").notNull().$type<DuplicateReviewReason>(),
    status: text("status").notNull().default("open").$type<DuplicateReviewStatus>(),
    resolvedBy: text("resolved_by"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("lead_duplicate_reviews_org_person_reason_uq").on(t.organizationId, t.personId, t.reason),
    index("lead_duplicate_reviews_org_status_idx").on(t.organizationId, t.status, t.createdAt),
  ],
);

export type ImportRunStatus = "uploaded" | "queued" | "running" | "completed" | "completed_with_issues" | "failed" | "cancelled";
export type ImportTargetKey = "leads" | "companies" | "suppressions";
export type ImportReport = { skipped: { row: number; reason: string }[]; skippedTotal: number };
export type LeadListSource = "csv" | "excel" | "google_sheet" | "baserow" | "discovery" | "api" | "manual" | "mixed";

/** A named audience (plan §3.3). A person can be in many lists, once each. */
export const leadLists = pgTable(
  "lead_lists",
  {
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    description: text("description"),
    source: text("source").notNull().default("manual").$type<LeadListSource>(),
    createdBy: text("created_by"),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("lead_lists_org_id_uq").on(t.organizationId, t.id),
    uniqueIndex("lead_lists_org_name_uq").on(t.organizationId, sql`lower(btrim(${t.name}))`),
  ],
);

export type LeadListAddedBy = "import" | "person" | "baserow" | "api";

export const leadListMemberships = pgTable(
  "lead_list_memberships",
  {
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    listId: uuid("list_id").notNull(),
    personId: uuid("person_id").notNull().references(() => people.id, { onDelete: "cascade" }),
    addedByType: text("added_by_type").notNull().$type<LeadListAddedBy>(),
    addedBy: text("added_by"),
    importRunId: uuid("import_run_id"),
    addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("lead_list_memberships_org_list_person_uq").on(t.organizationId, t.listId, t.personId),
    index("lead_list_memberships_org_person_idx").on(t.organizationId, t.personId),
  ],
);

export type ImportChunkStatus = "pending" | "running" | "done" | "failed";
export type ImportChunkResult = { inserted: number; duplicates: number; invalid: number; review: number; skipped: { row: number; reason: string }[] };

/** One slice of an import's rows (plan §3.6); committed with its people, identities and memberships. */
export const importChunks = pgTable(
  "import_chunks",
  {
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    runId: uuid("run_id").notNull().references(() => importRuns.id, { onDelete: "cascade" }),
    chunkNumber: integer("chunk_number").notNull(),
    startRow: integer("start_row").notNull(),
    endRow: integer("end_row").notNull(),
    /** The chunk's raw cells (by file column), cleared once the run finishes. */
    rows: jsonb("rows").$type<string[][] | null>(),
    status: text("status").notNull().default("pending").$type<ImportChunkStatus>(),
    attempts: integer("attempts").notNull().default(0),
    leaseHolder: text("lease_holder"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    result: jsonb("result").$type<ImportChunkResult>(),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("import_chunks_run_number_uq").on(t.runId, t.chunkNumber),
    index("import_chunks_org_idx").on(t.organizationId, t.runId),
  ],
);

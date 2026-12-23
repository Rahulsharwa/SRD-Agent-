import "server-only";

import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { normalizePhone } from "@/lib/leads/phone";
import { crmPersonContactPolicies } from "@/lib/crm/schema";
import { normalizeDomainForTargeting } from "@/lib/leads/domain";
import { normalizeEmail, normalizeLinkedinSlug } from "@/lib/leads/identity";
import { listIdsForPeople, setPersonLists } from "@/lib/leads/lists.server";
import { findPeopleByIdentity } from "@/lib/leads/records";
import { companies, importRuns, leadListMemberships, leadLists, people, type ImportRunStatus, type LeadListSource } from "@/lib/leads/schema";
import { TARGETS } from "@/lib/imports/mapping";
import { apiUsageDaily, campaignDailyMetrics } from "@/lib/analytics/schema";
import { CHANNEL_LABEL, dailyKey, parseDailyKey, parseUsageKey, providerLabel, usageKey } from "@/lib/analytics/rules";
import { mailboxes, outreachCampaignRevisions, outreachCampaigns, outreachEmails, outreachLeads, suppressionList } from "@/lib/outreach/schema";
import { eligibilityFor } from "@/lib/suppression/eligibility.server";
import { ELIGIBILITY_LABEL } from "@/lib/suppression/rules";
import { suppress, suppressInTransaction } from "@/lib/suppression/service";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { discoveryCampaigns, discoveryConfigVersions } from "@/lib/discovery/schema";
import { discoveryLeads } from "@/lib/discovery/pipeline/schema";
import { STOP_REASON_LABEL, type StopReason } from "@/lib/discovery/pipeline/types";
import { discoveryExecutions } from "@/lib/discovery/execution/schema";
import { leadResearch } from "@/lib/research/schema";
import type { BlueprintPurpose } from "../blueprints/types";
import {
  contactStatusLabel, emailChecksText, emailStatusLabel, experienceText, icpFitLabel, keywordLabel, leadSourceLabel, statusLabel,
  type Canonical, type CanonicalValues,
} from "./values";

/**
 * What each synced Baserow table holds, read from and written to PostgreSQL
 * (plan §4, §5). Values are keyed by the blueprint's field names; a value
 * `undefined` means AgentSDR does not manage that field for this row.
 *
 * Phase 7 covers Leads, Companies and Suppressions both ways and Campaigns,
 * Enrollments and Emails from PostgreSQL to Baserow; Phase 9 adds Lead Lists
 * (both ways), Import History (from PostgreSQL) and Leads' "Lead Lists"; Phase
 * 10 adds Daily Analytics and API Usage (from PostgreSQL). The
 * rest of the blueprints' tables are added by the phases that own their data.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type LocalRecord = { version: number; updatedAt: Date | null; values: Record<string, unknown> };
export type ApplyResult = { rejected: { field: string; reason: string; kind: "invalid_value" | "duplicate" }[] };
export type CreateResult =
  | { entityId: string; matchedExisting: boolean }
  | { invalid: string };

export type Adapter = {
  key: string;
  purpose: BlueprintPurpose;
  /** Fields compared and written both ways (by owner). */
  fields: readonly string[];
  /** Inbound-only fields kept in the base so their changes can be noticed (a Lead Status of "Do not contact"). */
  watch?: readonly string[];
  load(ids: string[]): Promise<Map<string, LocalRecord>>;
  /** Takes Baserow's values for these fields into PostgreSQL. Absent: inbound changes are not applied (push-only tables). */
  apply?(entityId: string, changes: Record<string, Canonical>): Promise<ApplyResult>;
  /** Side effects of a remote change, before any field is compared (a Do Not Contact tick suppresses the person). */
  signals?(entityId: string, base: CanonicalValues, remote: CanonicalValues): Promise<void>;
  /** A row the customer added in Baserow: create or match the PostgreSQL record, in `tx`. */
  create?(tx: Tx, remote: CanonicalValues): Promise<CreateResult>;
  /** A row deleted in Baserow: put it back, or wait for a person. */
  onRemoteDelete: "recreate" | "needs_person";
  /** A record deleted in AgentSDR: remove the row, or mark it. */
  onLocalDelete: "delete_row" | { patch: Record<string, Canonical> };
};

const BASEROW_ACTOR = { type: "integration" as const, ref: "baserow" };

/** Leads' fields that come from research and email verification (AgentSDR's; never taken from Baserow). */
const LEAD_RESEARCH_FIELDS = ["Email Status", "Research Status", "Research Summary", "ICP Fit", "ICP Reason", "Lead Temperature", "Buying Intent",
  "Intent Evidence", "Suggested Email Angle", "Research Sources", "Researched At"] as const;

/**
 * The research report and the email verdict of each person, as Leads values.
 * A person with neither gets no values (undefined: not managed for that row),
 * so a lead imported with these columns filled keeps them.
 */
async function researchValues(personIds: string[]): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  if (!personIds.length) return out;
  const reports = await db.select().from(leadResearch)
    .where(and(inOrg(leadResearch), inArray(leadResearch.personId, personIds), sql`${leadResearch.subjectKey} = 'person:' || ${leadResearch.personId}::text`));
  for (const r of reports) {
    const report = r.report;
    out.set(r.personId!, {
      "Research Status": statusLabel(r.status),
      "Research Summary": report?.summary ?? null,
      "ICP Fit": icpFitLabel(report?.icpFit?.value),
      "ICP Reason": report?.icpFit?.reason ?? null,
      "Lead Temperature": report?.temperature?.value ?? null,
      "Buying Intent": report?.intent?.value ?? null,
      "Intent Evidence": report?.buyingSignalQuote || report?.intent?.reason || null,
      "Suggested Email Angle": report?.emailAngle ?? null,
      "Research Sources": r.sources.length ? r.sources.map((src) => `[${src.id}] ${src.label}${src.url ? ` ${src.url}` : ""}`).join("\n") : null,
      "Researched At": r.researchedAt,
      ...(r.emailStatus ? { "Email Status": emailStatusLabel(r.emailStatus) } : {}),
    });
  }
  // The latest discovery verdict on the address outreach will use wins over research's.
  const verdicts = await db.select({ personId: discoveryLeads.personId, verifyStatus: discoveryLeads.verifyStatus, email: discoveryLeads.outreachEmail, checks: discoveryLeads.emailChecks })
    .from(discoveryLeads).where(and(inOrg(discoveryLeads), inArray(discoveryLeads.personId, personIds))).orderBy(discoveryLeads.updatedAt);
  for (const v of verdicts) {
    const check = v.checks.findLast((c) => c.email === v.email) ?? v.checks.at(-1);
    const label = v.verifyStatus === "invalid" ? "Invalid" : check ? emailStatusLabel(check.status) : v.verifyStatus === "pending" ? "Unverified" : null;
    if (label) out.set(v.personId, { ...out.get(v.personId), "Email Status": label });
  }
  return out;
}
const linkedinUrl = (slug: string | null) => (slug ? `https://www.linkedin.com/in/${slug}` : null);
const fullName = (first: string | null, last: string | null) => [first, last].filter(Boolean).join(" ") || null;

/* ------------------------------------------------------------- Leads & CRM */

const leads: Adapter = {
  key: "leads",
  purpose: "leads_crm",
  fields: ["Full Name", "First Name", "Last Name", "Email", "Phone", "LinkedIn URL", "Job Title", "Company", "Lead Lists", "Lead Source", "Do Not Contact", "Outreach Eligibility", "Lead Status",
    ...LEAD_RESEARCH_FIELDS],
  watch: [],
  async load(ids) {
    const rows = ids.length ? await db.select({
      person: people, doNotContact: sql<boolean>`coalesce(${crmPersonContactPolicies.doNotContact}, false)`,
    }).from(people).leftJoin(crmPersonContactPolicies, eq(crmPersonContactPolicies.personId, people.id))
      .where(and(inOrg(people), inArray(people.id, ids))) : [];
    const eligibility = new Map((await eligibilityFor(rows.map((row) => row.person.id))).map((row) => [row.personId, row.eligibility]));
    const lists = await listIdsForPeople(rows.map((row) => row.person.id));
    const research = await researchValues(rows.map((row) => row.person.id));
    return new Map(rows.map(({ person, doNotContact }) => [person.id, {
      version: person.version,
      updatedAt: person.updatedAt,
      values: {
        "Full Name": person.fullName ?? fullName(person.firstName, person.lastName),
        "First Name": person.firstName,
        "Last Name": person.lastName,
        "Email": person.email,
        "Phone": person.phone,
        "LinkedIn URL": linkedinUrl(person.linkedinUrl),
        "Job Title": person.title,
        "Company": person.companyId ? [person.companyId] : [],
        "Lead Lists": lists.get(person.id) ?? [],
        "Lead Source": leadSourceLabel(person.source),
        "Do Not Contact": doNotContact,
        "Outreach Eligibility": ELIGIBILITY_LABEL[eligibility.get(person.id) ?? "eligible"],
        // Only "Do not contact" is ours to set; any other status is the customer's.
        "Lead Status": doNotContact ? "Do not contact" : undefined,
        ...research.get(person.id),
      },
    }]));
  },
  async signals(entityId, base, remote) {
    const ticked = remote["Do Not Contact"] === true && base["Do Not Contact"] !== true;
    const status = remote["Lead Status"] === "Do not contact" && base["Lead Status"] !== "Do not contact";
    if (!ticked && !status) return;
    await suppress({
      event: "do_not_contact", personId: entityId, note: ticked ? "Do Not Contact ticked in Baserow (Leads)" : "Lead Status set to Do not contact in Baserow (Leads)",
      source: "baserow_leads", actor: BASEROW_ACTOR,
    });
  },
  async apply(entityId, changes) {
    const rejected: ApplyResult["rejected"] = [];
    const patch: Partial<typeof people.$inferInsert> = {};
    for (const [field, value] of Object.entries(changes)) {
      const str = typeof value === "string" ? value : null;
      switch (field) {
        case "Full Name": patch.fullName = str; break;
        case "First Name": patch.firstName = str; break;
        case "Last Name": patch.lastName = str; break;
        case "Job Title": patch.title = str; break;
        case "Phone": {
          if (!str) { patch.phone = null; break; }
          const phone = normalizePhone(str);
          if (phone) patch.phone = phone;
          else rejected.push({ field, reason: "Not a phone number AgentSDR can dial", kind: "invalid_value" });
          break;
        }
        case "LinkedIn URL": {
          const slug = normalizeLinkedinSlug(str);
          if (str && !slug) { rejected.push({ field, reason: "Not a LinkedIn profile URL", kind: "invalid_value" }); break; }
          if (slug && await otherPersonWith("linkedin", slug, entityId)) { rejected.push({ field, reason: "Another lead already has this LinkedIn profile", kind: "duplicate" }); break; }
          patch.linkedinUrl = slug;
          break;
        }
        case "Email": {
          // Applies from the next unsent step: a claimed or uncertain send keeps its frozen recipient (Phase 6).
          const address = normalizeEmail(str);
          if (str && !address) { rejected.push({ field, reason: "Not a valid email address", kind: "invalid_value" }); break; }
          if (address && await otherPersonWith("email", address, entityId)) { rejected.push({ field, reason: "Another lead already has this email address", kind: "duplicate" }); break; }
          patch.email = address;
          break;
        }
        case "Company": {
          const ids = Array.isArray(value) ? value : [];
          if (ids.length === 0) { patch.companyId = null; break; }
          if (ids.length > 1 || ids[0].startsWith("row:")) { rejected.push({ field, reason: "Link one company that AgentSDR knows", kind: "invalid_value" }); break; }
          const [company] = await db.select({ id: companies.id }).from(companies).where(and(inOrg(companies), eq(companies.id, ids[0])));
          if (company) patch.companyId = company.id;
          else rejected.push({ field, reason: "That company is not in AgentSDR", kind: "invalid_value" });
          break;
        }
        case "Lead Lists": {
          const ids = Array.isArray(value) ? value : [];
          if (ids.some((id) => id.startsWith("row:"))) { rejected.push({ field, reason: "Link only lists that AgentSDR knows", kind: "invalid_value" }); break; }
          const { unknown } = await setPersonLists(entityId, ids, { type: "baserow", ref: "baserow" });
          if (unknown.length) rejected.push({ field, reason: "That list is not in AgentSDR", kind: "invalid_value" });
          break;
        }
      }
    }
    if (Object.keys(patch).length) {
      await db.update(people).set({ ...patch, updatedAt: new Date() }).where(and(inOrg(people), eq(people.id, entityId)));
    }
    return { rejected };
  },
  async create(tx, remote) {
    const email = normalizeEmail(typeof remote["Email"] === "string" ? remote["Email"] : null);
    const slug = normalizeLinkedinSlug(typeof remote["LinkedIn URL"] === "string" ? remote["LinkedIn URL"] : null);
    if (!email && !slug) return { invalid: "A new lead needs an email address or a LinkedIn profile URL" };
    const matches = await findPeopleByIdentity(tx, { email, linkedinUrl: slug });
    if (new Set(matches.map((row) => row.id)).size > 1) return { invalid: "The email and LinkedIn profile belong to two different leads" };
    if (matches[0]) return { entityId: matches[0].id, matchedExisting: true };
    const str = (field: string) => (typeof remote[field] === "string" ? remote[field] as string : null);
    const [created] = await tx.insert(people).values({
      organizationId: currentOrganizationId(), email, linkedinUrl: slug,
      firstName: str("First Name"), lastName: str("Last Name"), fullName: str("Full Name") ?? fullName(str("First Name"), str("Last Name")),
      title: str("Job Title"), phone: str("Phone") ? normalizePhone(str("Phone") as string) : null, source: "baserow",
    }).returning({ id: people.id });
    return { entityId: created.id, matchedExisting: false };
  },
  onRemoteDelete: "needs_person",
  onLocalDelete: "delete_row",
};

async function otherPersonWith(kind: "email" | "linkedin", value: string, exceptId: string): Promise<boolean> {
  const [row] = await db.select({ id: people.id }).from(people).where(and(inOrg(people),
    kind === "email" ? sql`lower(${people.email}) = ${value}` : eq(people.linkedinUrl, value), sql`${people.id} <> ${exceptId}`)).limit(1);
  return Boolean(row);
}

const companiesAdapter: Adapter = {
  key: "companies",
  purpose: "leads_crm",
  fields: ["Name", "Domain", "LinkedIn URL"],
  async load(ids) {
    const rows = ids.length ? await db.select().from(companies).where(and(inOrg(companies), inArray(companies.id, ids))) : [];
    return new Map(rows.map((company) => [company.id, {
      version: company.version, updatedAt: company.updatedAt,
      values: { "Name": company.name, "Domain": company.domain, "LinkedIn URL": company.linkedinUrl },
    }]));
  },
  async apply(entityId, changes) {
    const rejected: ApplyResult["rejected"] = [];
    const patch: Partial<typeof companies.$inferInsert> = {};
    for (const [field, value] of Object.entries(changes)) {
      const str = typeof value === "string" ? value : null;
      if (field === "Name") patch.name = str;
      if (field === "LinkedIn URL") patch.linkedinUrl = str;
      if (field === "Domain") {
        const domain = str ? normalizeDomainForTargeting(str) : "";
        if (!domain) { rejected.push({ field, reason: "A company needs a domain", kind: "invalid_value" }); continue; }
        const [other] = await db.select({ id: companies.id }).from(companies)
          .where(and(inOrg(companies), eq(companies.domain, domain), sql`${companies.id} <> ${entityId}`)).limit(1);
        if (other) rejected.push({ field, reason: "Another company already has this domain", kind: "duplicate" });
        else patch.domain = domain;
      }
    }
    if (Object.keys(patch).length) {
      await db.update(companies).set({ ...patch, updatedAt: new Date() }).where(and(inOrg(companies), eq(companies.id, entityId)));
    }
    return { rejected };
  },
  async create(tx, remote) {
    const domain = typeof remote["Domain"] === "string" ? normalizeDomainForTargeting(remote["Domain"]) : "";
    if (!domain) return { invalid: "A new company needs a domain" };
    const [existing] = await tx.select({ id: companies.id }).from(companies).where(and(inOrg(companies), eq(companies.domain, domain)));
    if (existing) return { entityId: existing.id, matchedExisting: true };
    const [created] = await tx.insert(companies).values({
      organizationId: currentOrganizationId(), domain, name: typeof remote["Name"] === "string" ? remote["Name"] : null,
      linkedinUrl: typeof remote["LinkedIn URL"] === "string" ? remote["LinkedIn URL"] : null, source: "baserow",
    }).returning({ id: companies.id });
    return { entityId: created.id, matchedExisting: false };
  },
  onRemoteDelete: "needs_person",
  onLocalDelete: "delete_row",
};

const LIST_SOURCE_LABEL: Record<LeadListSource, string> = {
  csv: "CSV import", excel: "Excel import", google_sheet: "Google Sheet", baserow: "Baserow table", discovery: "Lead Discovery", api: "API", manual: "Manual", mixed: "Mixed",
};

const leadListsAdapter: Adapter = {
  key: "lead_lists",
  purpose: "leads_crm",
  fields: ["List", "Description", "Source", "Members"],
  async load(ids) {
    const rows = ids.length ? await db.select({
      list: leadLists,
      members: sql<number>`(select count(*)::int from ${leadListMemberships} m where m.organization_id = "lead_lists"."organization_id" and m.list_id = "lead_lists"."id")`,
    }).from(leadLists).where(and(inOrg(leadLists), inArray(leadLists.id, ids))) : [];
    return new Map(rows.map(({ list, members }) => [list.id, {
      version: list.version, updatedAt: list.updatedAt,
      values: { "List": list.name, "Description": list.description, "Source": LIST_SOURCE_LABEL[list.source] ?? "Manual", "Members": members },
    }]));
  },
  async apply(entityId, changes) {
    const rejected: ApplyResult["rejected"] = [];
    const patch: Partial<typeof leadLists.$inferInsert> = {};
    for (const [field, value] of Object.entries(changes)) {
      const str = typeof value === "string" ? value.trim() : null;
      if (field === "Description") patch.description = str || null;
      if (field === "List") {
        if (!str) { rejected.push({ field, reason: "A list needs a name", kind: "invalid_value" }); continue; }
        const [other] = await db.select({ id: leadLists.id }).from(leadLists)
          .where(and(inOrg(leadLists), sql`lower(btrim(${leadLists.name})) = lower(${str})`, sql`${leadLists.id} <> ${entityId}`)).limit(1);
        if (other) rejected.push({ field, reason: "Another list already has this name", kind: "duplicate" });
        else patch.name = str;
      }
    }
    if (Object.keys(patch).length) {
      await db.update(leadLists).set({ ...patch, updatedAt: new Date() }).where(and(inOrg(leadLists), eq(leadLists.id, entityId)));
    }
    return { rejected };
  },
  async create(tx, remote) {
    const name = typeof remote["List"] === "string" ? remote["List"].trim() : "";
    if (!name) return { invalid: "A new list needs a name" };
    const [existing] = await tx.select({ id: leadLists.id }).from(leadLists).where(and(inOrg(leadLists), sql`lower(btrim(${leadLists.name})) = lower(${name})`));
    if (existing) return { entityId: existing.id, matchedExisting: true };
    const [created] = await tx.insert(leadLists).values({
      organizationId: currentOrganizationId(), name, source: "baserow", createdBy: "Baserow",
      description: typeof remote["Description"] === "string" ? remote["Description"] : null,
    }).returning({ id: leadLists.id });
    return { entityId: created.id, matchedExisting: false };
  },
  onRemoteDelete: "needs_person",
  onLocalDelete: "delete_row",
};

const IMPORT_STATUS_LABEL: Record<ImportRunStatus, string> = {
  uploaded: "Queued", queued: "Queued", running: "Running", completed: "Completed", completed_with_issues: "Completed with issues", failed: "Failed", cancelled: "Cancelled",
};

function importSource(run: typeof importRuns.$inferSelect): string | null {
  if (run.source === "api") return "API";
  if (run.source !== "file") return null;
  return /\.csv$/i.test(run.filename ?? "") ? "CSV import" : "Excel import";
}

function mappingText(run: typeof importRuns.$inferSelect): string | null {
  const mapping = run.mapping && typeof run.mapping === "object" && !Array.isArray(run.mapping) ? run.mapping as Record<string, unknown> : {};
  const labels = new Map((TARGETS[run.targetKey]?.fields ?? []).map((f) => [f.key, f.label]));
  const lines = Object.entries(mapping).filter(([, index]) => typeof index === "number")
    .map(([key, index]) => `${labels.get(key) ?? key.replace(/^custom:/, "")} ← ${run.headers?.[index as number] ?? `Column ${(index as number) + 1}`}`);
  return lines.length ? lines.join("\n") : null;
}

const importHistory: Adapter = {
  key: "import_history",
  purpose: "leads_crm",
  fields: ["Import", "Lead List", "Source", "File Name", "Status", "Total Rows", "Processed", "Inserted", "Duplicates", "Invalid", "Needs Review",
    "Skipped Report", "Column Mapping", "Imported By", "Started At", "Finished At"],
  async load(ids) {
    const rows = ids.length ? await db.select().from(importRuns).where(and(inOrg(importRuns), inArray(importRuns.id, ids))) : [];
    return new Map(rows.map((run) => [run.id, {
      version: run.version, updatedAt: run.updatedAt,
      values: {
        "Import": `${run.filename ?? "Import"} · ${run.createdAt.toISOString().slice(0, 10)}`,
        "Lead List": run.targetListId ? [run.targetListId] : [],
        "Source": importSource(run), "File Name": run.filename, "Status": IMPORT_STATUS_LABEL[run.status] ?? "Completed",
        "Total Rows": run.totalRows, "Processed": run.processed, "Inserted": run.inserted, "Duplicates": run.duplicates,
        "Invalid": run.invalid, "Needs Review": run.review,
        "Skipped Report": run.report?.skipped.length ? run.report.skipped.map((s) => `Row ${s.row}: ${s.reason}`).join("\n") : null,
        "Column Mapping": mappingText(run), "Imported By": run.createdBy, "Started At": run.startedAt, "Finished At": run.finishedAt,
      },
    }]));
  },
  onRemoteDelete: "recreate",
  onLocalDelete: "delete_row",
};

const REASON_LABEL = { unsubscribed: "Unsubscribed", bounced: "Bounced", complaint: "Complained", manual: "Manual" } as const;
function sourceLabel(source: string | null): string {
  const value = (source ?? "").toLowerCase();
  if (value.includes("unsubscribe")) return "Unsubscribe link";
  if (value.includes("bounce") || value === "emailit" || value === "gmail") return "Bounce";
  if (value.includes("complaint")) return "Complaint";
  if (value.includes("reply")) return "Reply";
  if (value === "baserow_leads") return "Leads table";
  if (value.startsWith("baserow")) return "Suppressions table";
  if (value === "api" || value === "mcp") return "API";
  return "AgentSDR";
}

const suppressions: Adapter = {
  key: "suppressions",
  purpose: "leads_crm",
  fields: ["Email", "Lead", "Scope", "Reason", "Source", "Status", "Added At"],
  async load(ids) {
    const rows = ids.length ? await db.select().from(suppressionList).where(and(inOrg(suppressionList), inArray(suppressionList.id, ids))) : [];
    return new Map(rows.map((row) => [row.id, {
      version: row.version, updatedAt: row.createdAt,
      values: {
        "Email": row.email, "Lead": row.personId ? [row.personId] : [], "Scope": row.scope === "person" ? "Person" : "Address",
        "Reason": row.scope === "person" && row.reason === "manual" ? "Do not contact" : REASON_LABEL[row.reason] ?? "Manual",
        "Source": sourceLabel(row.source), "Status": "Active", "Added At": row.createdAt,
      },
    }]));
  },
  // Every field is AgentSDR's: an edit in Baserow is put back. Unticking or deleting never restores outreach (§5.1).
  async create(tx, remote) {
    const email = normalizeEmail(typeof remote["Email"] === "string" ? remote["Email"] : null);
    const leadIds = Array.isArray(remote["Lead"]) ? remote["Lead"].filter((id) => !id.startsWith("row:")) : [];
    const personId = leadIds[0] ?? null;
    const scope = remote["Scope"] === "Person" ? "person" : "address";
    let address = email;
    if (!address && personId) {
      const [person] = await tx.select({ email: people.email }).from(people).where(and(inOrg(people), eq(people.id, personId)));
      address = normalizeEmail(person?.email ?? null);
    }
    if (!address) return { invalid: "A suppression needs an email address, or a linked lead with one" };
    await suppressInTransaction(tx, {
      event: scope === "person" ? "manual_person" : "manual_address", scope, email: address, personId,
      note: "Added in Baserow (Suppressions)", source: "baserow_suppressions", actor: BASEROW_ACTOR,
    });
    const [row] = await tx.select({ id: suppressionList.id }).from(suppressionList).where(and(inOrg(suppressionList), eq(suppressionList.email, address)));
    if (!row) return { invalid: "The address could not be blocked" };
    return { entityId: row.id, matchedExisting: false };
  },
  onRemoteDelete: "recreate",
  onLocalDelete: { patch: { "Status": "Cleared" } },
};

/* ------------------------------------------------------------ Lead Discovery */

const METHOD_LABEL = { keyword: "Keyword", company: "Company", profile: "Profile" } as const;
const APPROVAL_LABEL = { draft: "Draft", awaiting_approval: "Awaiting approval", approved: "Approved" } as const;
/** A discovery run's status as a Discovery Status option (the campaign's own column is set only by older flows). */
const RUN_STATUS_LABEL: Record<string, string> = {
  queued: "Queued", running: "Running", reconciling: "Running", cancelling: "Running", paused: "Paused", completed: "Completed", failed: "Failed", cancelled: "Cancelled",
};

/** What a campaign searched for, one line per keyword, company or profile. */
function searchText(config: typeof discoveryConfigVersions.$inferSelect["config"] | null): string | null {
  if (!config) return null;
  if (config.method === "keyword") return config.keywords.map((k) => keywordLabel(k)).filter(Boolean).join("\n") || null;
  if (config.method === "company") {
    const titles = [...config.titles, ...config.equivalents].filter(Boolean).join(", ");
    return config.companies.map((c) => (typeof c === "string" ? c : JSON.stringify(c))).join("\n") + (titles ? `\nTitles: ${titles}` : "") || null;
  }
  return config.profileUrls.join("\n") || null;
}

const discoveryCampaignsAdapter: Adapter = {
  key: "discovery_campaigns",
  purpose: "leads_crm",
  fields: ["Campaign", "Method", "Description", "Keywords", "Max Profiles", "Revision", "Approval", "Discovery Status", "Enrichment Status",
    "Research Status", "Sync Status", "Pipeline Paused", "Pipeline Note", "Leads Found", "Leads Finished", "Leads Stopped", "Started At"],
  async load(ids) {
    if (!ids.length) return new Map();
    const rows = await db.select({
      campaign: discoveryCampaigns, config: discoveryConfigVersions.config,
      found: sql<number>`(select count(*)::int from ${discoveryLeads} l where l.organization_id = ${discoveryCampaigns.organizationId} and l.campaign_id = ${discoveryCampaigns.id})`,
      finished: sql<number>`(select count(*)::int from ${discoveryLeads} l where l.organization_id = ${discoveryCampaigns.organizationId} and l.campaign_id = ${discoveryCampaigns.id} and l.stage = 'done')`,
      stopped: sql<number>`(select count(*)::int from ${discoveryLeads} l where l.organization_id = ${discoveryCampaigns.organizationId} and l.campaign_id = ${discoveryCampaigns.id} and l.stage = 'stopped')`,
      startedAt: sql<Date | null>`(select min(e.created_at) from ${discoveryExecutions} e where e.organization_id = ${discoveryCampaigns.organizationId} and e.campaign_id = ${discoveryCampaigns.id})`,
      lastRun: sql<string | null>`(select e.status from ${discoveryExecutions} e where e.organization_id = ${discoveryCampaigns.organizationId} and e.campaign_id = ${discoveryCampaigns.id} order by e.created_at desc limit 1)`,
    }).from(discoveryCampaigns)
      .leftJoin(discoveryConfigVersions, and(eq(discoveryConfigVersions.organizationId, discoveryCampaigns.organizationId),
        eq(discoveryConfigVersions.campaignId, discoveryCampaigns.id), eq(discoveryConfigVersions.revision, discoveryCampaigns.revision)))
      .where(and(inOrg(discoveryCampaigns), inArray(discoveryCampaigns.id, ids)));
    return new Map(rows.map(({ campaign: c, config, found, finished, stopped, startedAt, lastRun }) => [c.id, {
      version: c.version, updatedAt: c.updatedAt,
      values: {
        "Campaign": c.name, "Method": METHOD_LABEL[c.method] ?? null, "Description": config?.description || null, "Keywords": searchText(config),
        "Max Profiles": config?.maxProfiles ?? null, "Revision": c.revision, "Approval": APPROVAL_LABEL[c.approvalStatus] ?? "Draft",
        "Discovery Status": c.discoveryStatus === "not_started" && lastRun ? RUN_STATUS_LABEL[lastRun] ?? statusLabel(lastRun) : statusLabel(c.discoveryStatus), "Enrichment Status": statusLabel(c.enrichmentStatus),
        "Research Status": statusLabel(c.researchStatus), "Sync Status": statusLabel(c.synchronizationStatus),
        "Pipeline Paused": c.pipelinePaused, "Pipeline Note": c.pipelineNote, "Leads Found": found, "Leads Finished": finished, "Leads Stopped": stopped,
        "Started At": startedAt ? new Date(startedAt) : null,
      },
    }]));
  },
  onRemoteDelete: "recreate",
  onLocalDelete: "delete_row",
};

const QUALIFICATION_LABEL: Record<string, string> = { ready: "Ready", review: "Review", missing_contact: "Missing contact" };

const discoveredLeadsAdapter: Adapter = {
  key: "discovered_leads",
  purpose: "leads_crm",
  fields: ["Name", "Lead", "Discovery Campaign", "Qualification Status", "Stage", "Job Title", "Company", "Location", "Headline", "Outreach Email",
    "Email 1", "Email 2", "Mobile 1", "Mobile 2", "Contact Status", "Total Emails", "Total Mobiles", "LinkedIn URL", "Experience Years",
    "Short Summary", "Key Expertise", "All Skills", "Company Website", "Company LinkedIn", "Company Industry", "Company Size", "Company Staff Count",
    "Current Job Since", "Current Job Location", "Current Job Summary", "Last Job Title", "Last Company", "Last Company Website",
    "Last Company LinkedIn", "Last Company Industry", "Last Job Location", "Last Job Start", "Last Job End", "Last Job Summary",
    "Total Positions", "Current Positions", "Previous Positions", "Experience History", "Education", "Professional Summary", "Research Hook",
    "Research Summary", "Keyword", "Search Query", "Email Checks", "Enrich Status", "Verify Status", "Research Status", "Sync Status",
    "Stop Reason", "Last Error", "SignalHire UID", "Data Source", "Source Status", "SignalHire Credits Left", "CRM Record ID",
    "Discovered At", "Enriched At", "Verified At", "Researched At", "Synced At"],
  async load(ids) {
    if (!ids.length) return new Map();
    const rows = await db.select({
      lead: discoveryLeads, name: people.fullName, first: people.firstName, last: people.lastName,
      summary: sql<string | null>`(select r.report->>'summary' from ${leadResearch} r where r.organization_id = ${discoveryLeads.organizationId}
        and r.subject_key = 'person:' || ${discoveryLeads.personId}::text)`,
      // Which keyword page found this person: the attribution of their identity, and the batch that page ran as.
      found: sql<{ spec: Record<string, unknown> | null; query: string | null } | null>`(select jsonb_build_object('spec', b.candidate->'keyword'->'spec', 'query', b.reference)
        from discovery_attributions a
        join discovery_identities i on i.organization_id = a.organization_id and i.id = a.identity_id
        join discovery_batches b on b.organization_id = a.organization_id and b.execution_id = a.execution_id
          and (a.source_ref = b.source_ref or a.source_ref like b.source_ref || ':%')
        where a.organization_id = ${discoveryLeads.organizationId} and i.person_id = ${discoveryLeads.personId}
          and (${discoveryLeads.executionId} is null or a.execution_id = ${discoveryLeads.executionId})
        order by a.discovered_at, length(b.source_ref) desc limit 1)`,
    }).from(discoveryLeads).innerJoin(people, eq(people.id, discoveryLeads.personId))
      .where(and(inOrg(discoveryLeads), inArray(discoveryLeads.id, ids)));
    return new Map(rows.map(({ lead: l, name, first, last, summary, found }) => {
      const e = l.enrichment;
      return [l.id, {
        version: l.version, updatedAt: l.updatedAt,
        values: {
          "Name": name ?? fullName(first, last) ?? e?.person_name ?? l.linkedinUrl,
          "Lead": [l.personId], "Discovery Campaign": [l.campaignId],
          "Keyword": keywordLabel(found?.spec as Parameters<typeof keywordLabel>[0]), "Search Query": found?.query ?? null,
          "LinkedIn URL": l.linkedinUrl, "Stage": statusLabel(l.stage), "Stop Reason": l.stopReason ? STOP_REASON_LABEL[l.stopReason as StopReason] ?? statusLabel(l.stopReason) : null,
          "Enrich Status": statusLabel(l.enrichStatus), "Verify Status": statusLabel(l.verifyStatus),
          "Research Status": statusLabel(l.researchStatus), "Sync Status": statusLabel(l.syncStatus),
          "Headline": e?.headline || null, "Job Title": e?.job_title || null, "Location": e?.location || null, "Company": e?.company_name || null,
          "Company Website": e?.company_website || null, "Company LinkedIn": e?.company_linkedin || null, "Company Industry": e?.company_industry || null,
          "Company Size": e?.company_size || null, "Current Job Since": e?.current_job_start_date || null,
          "Email 1": e?.email_1 || null, "Email 2": e?.email_2 || null, "Mobile 1": e?.mobile_1 || null, "Mobile 2": e?.mobile_2 || null,
          "Contact Status": contactStatusLabel(e?.contact_status), "Outreach Email": l.outreachEmail, "Email Checks": emailChecksText(l.emailChecks),
          "Professional Summary": e?.summary || e?.professional_summary || null, "Key Expertise": e?.key_expertise || null,
          "Experience History": e?.experience_history || experienceText(e?.experience_history_json), "Education": e?.education_history || null,
          "Qualification Status": QUALIFICATION_LABEL[e?.qualification_status ?? ""] ?? null,
          "Total Emails": e ? e.total_emails ?? [e.email_1, e.email_2].filter(Boolean).length : null,
          "Total Mobiles": e ? e.total_mobiles ?? [e.mobile_1, e.mobile_2].filter(Boolean).length : null,
          "Experience Years": e?.experience_years ?? null, "Short Summary": e?.short_summary || null, "All Skills": e?.all_skills || null,
          "Company Staff Count": e?.company_staff_count != null && e.company_staff_count !== "" ? String(e.company_staff_count) : null,
          "Current Job Location": e?.current_job_location || null, "Current Job Summary": e?.current_job_summary || null,
          "Last Job Title": e?.last_job_title || null, "Last Company": e?.last_company_name || null,
          "Last Company Website": e?.last_company_website || null, "Last Company LinkedIn": e?.last_company_linkedin || null,
          "Last Company Industry": e?.last_company_industry || null, "Last Job Location": e?.last_job_location || null,
          "Last Job Start": e?.last_job_start_date || null, "Last Job End": e?.last_job_end_date || null, "Last Job Summary": e?.last_job_summary || null,
          "Total Positions": e?.total_positions ?? null, "Current Positions": e?.current_positions ?? null, "Previous Positions": e?.previous_positions ?? null,
          "SignalHire UID": e?.source_uid || null, "Data Source": e ? e.data_source ?? "SignalHire" : null, "Source Status": e?.source_status || null,
          "Research Hook": e?.research_hook || null, "Research Summary": summary, "SignalHire Credits Left": l.creditsLeft,
          "CRM Record ID": l.crmRecordId, "Last Error": l.lastError, "Discovered At": l.createdAt, "Enriched At": l.enrichedAt,
          "Verified At": l.verifiedAt, "Researched At": l.researchedAt, "Synced At": l.syncedAt,
        },
      }];
    }));
  },
  onRemoteDelete: "recreate",
  onLocalDelete: "delete_row",
};

/* ------------------------------------------------------ Campaigns & Analytics */

const CAMPAIGN_STATUS = { draft: "Draft", active: "Active", paused: "Paused", completed: "Completed" } as const;
const PRIORITY = { urgent: "Urgent", high: "High", medium: "Medium", low: "Low" } as const;

const campaigns: Adapter = {
  key: "campaigns",
  purpose: "campaigns",
  // Draft edits from Baserow (§3.4) are not taken yet: the table is written from PostgreSQL.
  fields: ["Name", "Channel", "Status", "Priority", "Revision"],
  async load(ids) {
    const rows = ids.length ? await db.select({
      campaign: outreachCampaigns,
      revision: sql<number | null>`(select max(r.revision) from ${outreachCampaignRevisions} r where r.campaign_id = "outreach_campaigns"."id")`,
    }).from(outreachCampaigns).where(and(inOrg(outreachCampaigns), inArray(outreachCampaigns.id, ids))) : [];
    return new Map(rows.map(({ campaign, revision }) => [campaign.id, {
      version: campaign.version, updatedAt: campaign.updatedAt,
      values: { "Name": campaign.name, "Channel": "Email", "Status": CAMPAIGN_STATUS[campaign.status] ?? "Draft", "Priority": PRIORITY[campaign.priority] ?? "Medium", "Revision": revision },
    }]));
  },
  onRemoteDelete: "recreate",
  onLocalDelete: "delete_row",
};

const ENROLLMENT_STATUS: Record<string, string> = {
  pending: "Active", initial_sent: "Active", in_follow_up: "Active", reply_processing: "Active",
  sequence_completed: "Completed", reply_received: "Replied", bounced: "Bounced", suppressed: "Stopped", failed: "Failed",
};

const enrollments: Adapter = {
  key: "enrollments",
  purpose: "campaigns",
  fields: ["Enrollment", "Campaign", "Campaign Revision", "Lead ID", "Lead Name", "Lead Email", "Company", "Status", "Current Step", "Next Send At", "Mailbox"],
  async load(ids) {
    const rows = ids.length ? await db.select({ lead: outreachLeads, person: people, company: companies.name, mailbox: mailboxes.emailAddress })
      .from(outreachLeads).innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
      .innerJoin(people, eq(people.id, outreachLeads.personId)).leftJoin(companies, eq(companies.id, people.companyId))
      .leftJoin(mailboxes, eq(mailboxes.id, outreachLeads.mailboxId))
      .where(and(inOrg(outreachCampaigns), inArray(outreachLeads.id, ids))) : [];
    return new Map(rows.map(({ lead, person, company, mailbox }) => {
      const name = person.fullName ?? fullName(person.firstName, person.lastName);
      return [lead.id, {
        version: lead.version, updatedAt: lead.updatedAt,
        values: {
          "Enrollment": name ?? person.email ?? lead.id, "Campaign": [lead.campaignId], "Campaign Revision": lead.campaignRevision,
          "Lead ID": person.id, "Lead Name": name, "Lead Email": person.email, "Company": company,
          "Status": ENROLLMENT_STATUS[lead.sequenceStatus] ?? "Active", "Current Step": lead.currentStep, "Next Send At": lead.nextSendAt, "Mailbox": mailbox,
        },
      }];
    }));
  },
  onRemoteDelete: "recreate",
  onLocalDelete: "delete_row",
};

function emailStatus(status: string, emailitStatus: string | null): string {
  if (status === "sent") {
    if (emailitStatus === "bounced") return "Bounced";
    if (emailitStatus === "delivered") return "Delivered";
    return "Sent";
  }
  return { scheduled: "Scheduled", failed: "Failed", uncertain: "Uncertain", manual_review: "Manual review" }[status] ?? "Scheduled";
}

const emails: Adapter = {
  key: "emails",
  purpose: "campaigns",
  fields: ["Subject", "Campaign", "Enrollment", "Campaign Revision", "Lead ID", "Lead Name", "Lead Email", "Company", "Step Number", "Type", "Body",
    "From", "To", "Status", "Sent At", "Error", "Provider Message ID", "Thread ID"],
  async load(ids) {
    const rows = ids.length ? await db.select({ email: outreachEmails, lead: outreachLeads, person: people, company: companies.name, from: mailboxes.emailAddress })
      .from(outreachEmails).innerJoin(outreachLeads, eq(outreachLeads.id, outreachEmails.leadId))
      .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
      .innerJoin(people, eq(people.id, outreachLeads.personId)).leftJoin(companies, eq(companies.id, people.companyId))
      .leftJoin(mailboxes, eq(mailboxes.id, outreachEmails.mailboxId))
      .where(and(inOrg(outreachCampaigns), inArray(outreachEmails.id, ids))) : [];
    return new Map(rows.map(({ email, lead, person, company, from }) => [email.id, {
      version: email.version, updatedAt: email.sentAt ?? email.createdAt,
      values: {
        "Subject": email.subject ?? `Step ${email.stepNumber}`, "Campaign": [lead.campaignId], "Enrollment": [lead.id],
        "Campaign Revision": email.strategyRevision, "Lead ID": person.id, "Lead Name": person.fullName ?? fullName(person.firstName, person.lastName),
        "Lead Email": person.email, "Company": company, "Step Number": email.stepNumber, "Type": email.stepNumber === 1 ? "First mail" : "Follow-up",
        "Body": email.body, "From": from, "To": email.recipient ?? person.email, "Status": emailStatus(email.status, email.emailitStatus),
        "Sent At": email.sentAt, "Error": email.error, "Provider Message ID": email.emailitMessageId ?? email.messageId, "Thread ID": email.threadId,
      },
    }]));
  },
  onRemoteDelete: "recreate",
  onLocalDelete: "delete_row",
};

/* Roll-ups (plan §3.7): keyed by what they count, not by row id, so a rebuild keeps the same Baserow row. */

const dailyAnalytics: Adapter = {
  key: "daily_analytics",
  purpose: "campaigns",
  fields: ["Day", "Date", "Campaign", "Channel", "Sent", "Delivered", "Unique Opens", "Unique Clicks", "Replied", "Positive Replies",
    "Bounced", "Unsubscribed", "Meetings Booked"],
  async load(ids) {
    const keys = ids.map(parseDailyKey).filter((k): k is NonNullable<typeof k> => k !== null);
    if (!keys.length) return new Map();
    const rows = await db.select({ metric: campaignDailyMetrics, name: outreachCampaigns.name }).from(campaignDailyMetrics)
      .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, campaignDailyMetrics.campaignId))
      .where(and(inOrg(campaignDailyMetrics), inArray(campaignDailyMetrics.campaignId, [...new Set(keys.map((k) => k.campaignId))]),
        inArray(campaignDailyMetrics.day, [...new Set(keys.map((k) => k.day))])));
    const wanted = new Set(ids);
    const out = new Map<string, LocalRecord>();
    for (const { metric: m, name } of rows) {
      const id = dailyKey({ campaignId: m.campaignId, channel: m.channel, day: m.day });
      if (!wanted.has(id)) continue;
      out.set(id, {
        version: m.version, updatedAt: m.updatedAt,
        values: {
          "Day": `${m.day} · ${name}`, "Date": m.day, "Campaign": [m.campaignId], "Channel": CHANNEL_LABEL[m.channel] ?? "Email",
          "Sent": m.sent, "Delivered": m.delivered, "Unique Opens": m.uniqueOpens, "Unique Clicks": m.uniqueClicks, "Replied": m.replies,
          "Positive Replies": m.positiveReplies, "Bounced": m.bounces, "Unsubscribed": m.unsubscribes, "Meetings Booked": m.meetings,
        },
      });
    }
    return out;
  },
  onRemoteDelete: "recreate",
  onLocalDelete: "delete_row",
};

const apiUsage: Adapter = {
  key: "api_usage",
  purpose: "campaigns",
  fields: ["Day", "Date", "Provider", "Action", "Requests", "Errors", "Cost USD"],
  async load(ids) {
    const keys = ids.map(parseUsageKey).filter((k): k is NonNullable<typeof k> => k !== null);
    if (!keys.length) return new Map();
    const rows = await db.select().from(apiUsageDaily).where(and(inOrg(apiUsageDaily),
      inArray(apiUsageDaily.provider, [...new Set(keys.map((k) => k.provider))]), inArray(apiUsageDaily.day, [...new Set(keys.map((k) => k.day))])));
    const wanted = new Set(ids);
    const out = new Map<string, LocalRecord>();
    for (const row of rows) {
      const id = usageKey(row);
      if (!wanted.has(id)) continue;
      out.set(id, {
        version: row.version, updatedAt: row.updatedAt,
        values: {
          "Day": `${row.day} · ${providerLabel(row.provider)} · ${row.action}`, "Date": row.day, "Provider": providerLabel(row.provider),
          "Action": row.action, "Requests": row.requests, "Errors": row.errors, "Cost USD": Number(row.costUsd),
        },
      });
    }
    return out;
  },
  onRemoteDelete: "recreate",
  onLocalDelete: "delete_row",
};

export const ADAPTERS: Record<string, Adapter> = Object.fromEntries(
  [leads, companiesAdapter, leadListsAdapter, importHistory, suppressions, discoveryCampaignsAdapter, discoveredLeadsAdapter, campaigns, enrollments, emails, dailyAnalytics, apiUsage].map((adapter) => [`${adapter.purpose}:${adapter.key}`, adapter]),
);

export function adapterFor(purpose: string, key: string): Adapter | null {
  return ADAPTERS[`${purpose}:${key}`] ?? null;
}

/** Every entity of a table, with its current version: the first push when a workspace is switched on. */
export async function allEntityVersions(purpose: string, key: string): Promise<{ id: string; version: number }[]> {
  const org = currentOrganizationId();
  switch (`${purpose}:${key}`) {
    case "leads_crm:leads": return db.select({ id: people.id, version: people.version }).from(people).where(eq(people.organizationId, org));
    case "leads_crm:companies": return db.select({ id: companies.id, version: companies.version }).from(companies).where(eq(companies.organizationId, org));
    case "leads_crm:lead_lists": return db.select({ id: leadLists.id, version: leadLists.version }).from(leadLists).where(eq(leadLists.organizationId, org));
    case "leads_crm:import_history": return db.select({ id: importRuns.id, version: importRuns.version }).from(importRuns).where(eq(importRuns.organizationId, org));
    case "leads_crm:suppressions": return db.select({ id: suppressionList.id, version: suppressionList.version }).from(suppressionList).where(eq(suppressionList.organizationId, org));
    case "leads_crm:discovery_campaigns": return db.select({ id: discoveryCampaigns.id, version: discoveryCampaigns.version }).from(discoveryCampaigns).where(eq(discoveryCampaigns.organizationId, org));
    case "leads_crm:discovered_leads": return db.select({ id: discoveryLeads.id, version: discoveryLeads.version }).from(discoveryLeads).where(eq(discoveryLeads.organizationId, org));
    case "campaigns:campaigns": return db.select({ id: outreachCampaigns.id, version: outreachCampaigns.version }).from(outreachCampaigns).where(eq(outreachCampaigns.organizationId, org));
    case "campaigns:enrollments": return db.select({ id: outreachLeads.id, version: outreachLeads.version }).from(outreachLeads)
      .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId)).where(eq(outreachCampaigns.organizationId, org));
    case "campaigns:emails": return db.select({ id: outreachEmails.id, version: outreachEmails.version }).from(outreachEmails)
      .innerJoin(outreachLeads, eq(outreachLeads.id, outreachEmails.leadId)).innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
      .where(eq(outreachCampaigns.organizationId, org));
    case "campaigns:daily_analytics": return (await db.select({ campaignId: campaignDailyMetrics.campaignId, channel: campaignDailyMetrics.channel,
      day: campaignDailyMetrics.day, version: campaignDailyMetrics.version }).from(campaignDailyMetrics).where(eq(campaignDailyMetrics.organizationId, org)))
      .map((row) => ({ id: dailyKey(row), version: row.version }));
    case "campaigns:api_usage": return (await db.select({ provider: apiUsageDaily.provider, action: apiUsageDaily.action, day: apiUsageDaily.day,
      version: apiUsageDaily.version }).from(apiUsageDaily).where(eq(apiUsageDaily.organizationId, org)))
      .map((row) => ({ id: usageKey(row), version: row.version }));
    default: return [];
  }
}

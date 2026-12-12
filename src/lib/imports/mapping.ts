/**
 * Import mapping, pure and client-safe (plan §3.6): what each import target
 * takes, which file column feeds which field, and how one file row becomes
 * the values a chunk writes. The wizard (ImportWizard.tsx) and the worker
 * (worker.server.ts) both use it, so the preview and the import agree.
 */
import type { LeadColumnType, LeadEntity } from "@/lib/leads/types";

export type ImportTargetKey = "leads" | "companies" | "suppressions";

export type TargetField = { key: string; label: string; required?: boolean; aliases: readonly string[]; hint?: string };

/** One of: a core field, or a custom lead field (`custom:<x_key>`). */
export type CustomField = { key: string; label: string; type: LeadColumnType };

const normalized = (value: unknown) => String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");

/** Header aliases for the first guess (a superset of the older People import's, src/lib/leads/importRows.ts, which is unchanged). */
export const HEADER_ALIASES = {
  email: ["email", "emailaddress", "workemail", "businessemail", "mail"],
  linkedinUrl: ["linkedin", "linkedinurl", "linkedinprofile", "linkedinprofileurl", "profileurl"],
  fullName: ["name", "fullname", "contactname", "leadname"],
  firstName: ["firstname", "first", "givenname"],
  lastName: ["lastname", "last", "surname", "familyname"],
  title: ["title", "jobtitle", "headline", "position", "role"],
  companyName: ["company", "companyname", "organization", "organisation", "account", "accountname"],
  companyDomain: ["domain", "companydomain", "website", "companywebsite", "companyurl", "url"],
  notes: ["notes", "note", "comments"],
  phone: ["phone", "phonenumber", "mobile", "mobilephone", "mobilenumber", "whatsapp", "whatsappnumber", "workphone"],
} as const;

export const TARGETS: Record<ImportTargetKey, { label: string; entity: LeadEntity | null; fields: TargetField[]; needsOneOf?: string[] }> = {
  leads: {
    label: "Leads",
    entity: "person",
    needsOneOf: ["email", "linkedinUrl"],
    fields: [
      { key: "email", label: "Email", aliases: HEADER_ALIASES.email, hint: "Email or LinkedIn URL is needed" },
      { key: "linkedinUrl", label: "LinkedIn URL", aliases: HEADER_ALIASES.linkedinUrl },
      { key: "firstName", label: "First name", aliases: HEADER_ALIASES.firstName },
      { key: "lastName", label: "Last name", aliases: HEADER_ALIASES.lastName },
      { key: "fullName", label: "Full name", aliases: HEADER_ALIASES.fullName },
      { key: "title", label: "Job title", aliases: HEADER_ALIASES.title },
      { key: "companyName", label: "Company", aliases: HEADER_ALIASES.companyName },
      { key: "companyDomain", label: "Company domain", aliases: HEADER_ALIASES.companyDomain },
      { key: "phone", label: "Phone", aliases: HEADER_ALIASES.phone },
      { key: "notes", label: "Notes", aliases: HEADER_ALIASES.notes },
    ],
  },
  companies: {
    label: "Companies",
    entity: "company",
    fields: [
      { key: "domain", label: "Domain", required: true, aliases: [...HEADER_ALIASES.companyDomain] },
      { key: "name", label: "Name", aliases: [...HEADER_ALIASES.companyName, "name"] },
      { key: "linkedinUrl", label: "LinkedIn URL", aliases: HEADER_ALIASES.linkedinUrl },
    ],
  },
  suppressions: {
    label: "Suppressions",
    entity: null,
    fields: [
      { key: "email", label: "Email", required: true, aliases: HEADER_ALIASES.email },
      { key: "note", label: "Note", aliases: ["note", "notes", "reason", "comment"] },
    ],
  },
};

export const IMPORT_TARGET_KEYS = Object.keys(TARGETS) as ImportTargetKey[];
export const isImportTarget = (value: unknown): value is ImportTargetKey => typeof value === "string" && value in TARGETS;

/** Field key → file column index. */
export type ImportMapping = Record<string, number>;

export const customKey = (key: string) => `custom:${key}`;

/** Every field a target offers, core first, then the organization's custom fields for that entity. */
export function targetFields(target: ImportTargetKey, custom: CustomField[] = []): TargetField[] {
  const spec = TARGETS[target];
  return [
    ...spec.fields,
    ...(spec.entity ? custom.map((field) => ({ key: customKey(field.key), label: field.label, aliases: [normalized(field.label)] })) : []),
  ];
}

/** A first guess from the headers; each column feeds at most one field. */
export function suggestMapping(headers: string[], target: ImportTargetKey, custom: CustomField[] = []): ImportMapping {
  const mapping: ImportMapping = {};
  const used = new Set<number>();
  const names = headers.map(normalized);
  for (const field of targetFields(target, custom)) {
    const index = names.findIndex((name, i) => !used.has(i) && name && (field.aliases as readonly string[]).includes(name));
    if (index >= 0) { mapping[field.key] = index; used.add(index); }
  }
  return mapping;
}

/** Why a mapping cannot start, or null. */
export function mappingProblem(mapping: ImportMapping, target: ImportTargetKey, columnCount: number, custom: CustomField[] = []): string | null {
  const allowed = new Set(targetFields(target, custom).map((field) => field.key));
  for (const [key, index] of Object.entries(mapping)) {
    if (!allowed.has(key)) return `Unknown field: ${key}`;
    if (!Number.isInteger(index) || index < 0 || index >= columnCount) return `No such column for ${key}`;
  }
  const spec = TARGETS[target];
  for (const field of spec.fields) if (field.required && mapping[field.key] === undefined) return `Map a column to ${field.label}`;
  if (spec.needsOneOf && !spec.needsOneOf.some((key) => mapping[key] !== undefined)) {
    return `Map a column to ${spec.needsOneOf.map((key) => spec.fields.find((f) => f.key === key)?.label ?? key).join(" or ")}`;
  }
  return null;
}

/** One file row → { field: text } for the mapped fields; blank cells are null. */
export function mapRow(row: readonly (string | null | undefined)[], mapping: ImportMapping): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const [key, index] of Object.entries(mapping)) out[key] = String(row[index] ?? "").trim() || null;
  return out;
}

/**
 * A custom field's text from the file → the JSON value stored in `custom`
 * (src/lib/leads/types.ts PG_TYPE_FOR_COLUMN_TYPE). `invalid` when it cannot be read as that type.
 */
export function coerceCustomValue(type: LeadColumnType, text: string | null): { value: unknown } | { invalid: string } {
  if (text === null) return { value: null };
  switch (type) {
    case "number":
    case "currency": {
      const n = Number(text.replace(/[,\s]/g, "").replace(/^[$€£₹]/, ""));
      return Number.isFinite(n) ? { value: n } : { invalid: `"${text}" is not a number` };
    }
    case "boolean": {
      const v = text.toLowerCase();
      if (["true", "yes", "y", "1", "x"].includes(v)) return { value: true };
      if (["false", "no", "n", "0"].includes(v)) return { value: false };
      return { invalid: `"${text}" is not yes or no` };
    }
    case "date": {
      const time = Date.parse(text);
      return Number.isFinite(time) ? { value: new Date(time).toISOString() } : { invalid: `"${text}" is not a date` };
    }
    case "multiselect": return { value: [...new Set(text.split(/[;,]/).map((part) => part.trim()).filter(Boolean))] };
    case "json": {
      try { return { value: JSON.parse(text) }; } catch { return { value: text }; }
    }
    default: return { value: text };
  }
}

/** Rows per chunk: small enough for one transaction, large enough to move 10,000 rows in a minute. */
export const CHUNK_ROWS = 250;
export const MAX_IMPORT_ROWS = 50_000;
export const MAX_IMPORT_BYTES = 20 * 1024 * 1024;
/** Skipped rows kept for the report. */
export const MAX_REPORTED_SKIPS = 200;

export function chunkBounds(total: number, size = CHUNK_ROWS): { chunk: number; start: number; end: number }[] {
  const out: { chunk: number; start: number; end: number }[] = [];
  for (let start = 0, chunk = 0; start < total; start += size, chunk += 1) out.push({ chunk, start, end: Math.min(total, start + size) });
  return out;
}

export type ImportRunStatus = "uploaded" | "queued" | "running" | "completed" | "completed_with_issues" | "failed" | "cancelled";
export const RUN_STATUS_LABEL: Record<ImportRunStatus, string> = {
  uploaded: "Waiting for mapping", queued: "Queued", running: "Running", completed: "Completed",
  completed_with_issues: "Completed with issues", failed: "Failed", cancelled: "Cancelled",
};
export const isFinished = (status: ImportRunStatus) => status === "completed" || status === "completed_with_issues" || status === "failed" || status === "cancelled";

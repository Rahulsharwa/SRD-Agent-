import { createHash } from "node:crypto";
import type { BlueprintField, FieldOwner } from "../blueprints/types";

/**
 * The Baserow sync's values, pure (plan §3.2, §5).
 *
 * Every value is compared in one canonical form, whichever side it came from:
 * text trimmed ('' is null), emails lower case, numbers as numbers, booleans
 * never null, dates as ISO strings, a single select as its option text, a
 * multiple select as sorted option texts, a link as the sorted AgentSDR ids
 * of the rows it points at (`row:<n>` for a Baserow row AgentSDR does not
 * know). `undefined` from AgentSDR means "this side does not manage the
 * field": it is neither written nor compared.
 */

export type Canonical = string | number | boolean | string[] | null;
export type CanonicalValues = Record<string, Canonical>;

/** Fields the sync reads and writes: everything but Baserow's own timestamps and the two identity fields. */
export function syncedFields(fields: readonly BlueprintField[]): BlueprintField[] {
  return fields.filter((field) => !field.system && field.kind !== "created_on" && field.kind !== "last_modified");
}

/** AgentSDR's value, in canonical form. */
export function canonicalLocal(field: Pick<BlueprintField, "kind">, value: unknown): Canonical | undefined {
  if (value === undefined) return undefined;
  switch (field.kind) {
    case "number": {
      if (value === null || value === "") return null;
      const n = typeof value === "number" ? value : Number(value);
      return Number.isFinite(n) ? n : null;
    }
    case "boolean": return value === true || value === "true";
    case "date": return dateOnly(value);
    case "datetime": return isoTime(value);
    case "multiple_select": return Array.isArray(value) ? [...new Set(value.map(String).filter(Boolean))].sort() : [];
    case "link": return Array.isArray(value) ? [...new Set(value.map(String).filter(Boolean))].sort() : value ? [String(value)] : [];
    case "email": return text(value)?.toLowerCase() ?? null;
    default: return text(value);
  }
}

/**
 * Baserow's value (user field names), in canonical form. `rowToEntity` turns
 * a linked Baserow row id into the AgentSDR id it is mapped to.
 */
export function canonicalRemote(field: Pick<BlueprintField, "kind">, value: unknown, rowToEntity: (rowId: number) => string | null = () => null): Canonical {
  switch (field.kind) {
    case "number": {
      if (value === null || value === undefined || value === "") return null;
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    }
    case "boolean": return value === true;
    case "date": return dateOnly(value);
    case "datetime": return isoTime(value);
    case "single_select":
      return value && typeof value === "object" && "value" in value ? text((value as { value: unknown }).value) : text(value);
    case "multiple_select":
      return Array.isArray(value) ? [...new Set(value.map((item) => (item && typeof item === "object" ? text((item as { value?: unknown }).value) : text(item))).filter((v): v is string => Boolean(v)))].sort() : [];
    case "link":
      return Array.isArray(value)
        ? [...new Set(value.map((item) => {
          const id = Number(item && typeof item === "object" ? (item as { id?: unknown }).id : item);
          return Number.isInteger(id) ? rowToEntity(id) ?? `row:${id}` : null;
        }).filter((v): v is string => Boolean(v)))].sort()
        : [];
    case "email": return text(value)?.toLowerCase() ?? null;
    default: return text(value);
  }
}

export function sameValue(a: Canonical | undefined, b: Canonical | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export function valuesHash(values: CanonicalValues): string {
  const sorted = Object.keys(values).sort().map((key) => [key, values[key]]);
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const out = String(value).trim();
  return out ? out : null;
}

function isoTime(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function dateOnly(value: unknown): string | null {
  const iso = isoTime(value);
  return iso ? iso.slice(0, 10) : null;
}

/* ------------------------------------------------------------ three-way */

export type FieldPlanInput = {
  name: string;
  owner: FieldOwner;
  base: Canonical | undefined;
  local: Canonical | undefined;
  remote: Canonical;
};

export type InboundDecision =
  /** Take Baserow's value into AgentSDR. */
  | { field: string; action: "apply"; value: Canonical; rule: "remote_only" | "owner_baserow" | "later_wins" }
  /** Keep AgentSDR's value; the next write puts it back in Baserow. */
  | { field: string; action: "keep"; rule: "owner_agentsdr" | "later_wins" | "not_managed" }
  /** Nothing to do (unchanged, or both sides already agree). */
  | { field: string; action: "none" };

/**
 * One field arriving from Baserow (plan §5). Base is what was last written or
 * read. One side changed → take it. Both changed to the same value → nothing.
 * Both changed differently → the owner wins; for `both` fields the later
 * change wins (and the caller keeps the other value as a conflict). A change
 * equal to the base is not a change (loop prevention).
 */
export function inboundDecision(input: FieldPlanInput, remoteIsLater: boolean): InboundDecision {
  const { name, owner, base, local, remote } = input;
  const remoteChanged = !sameValue(remote, base);
  if (!remoteChanged) return { field: name, action: "none" };
  if (local === undefined) return { field: name, action: "keep", rule: "not_managed" };
  if (sameValue(remote, local)) return { field: name, action: "none" };
  const localChanged = !sameValue(local, base);
  if (owner === "agentsdr") return { field: name, action: "keep", rule: "owner_agentsdr" };
  if (!localChanged) return { field: name, action: "apply", value: remote, rule: "remote_only" };
  if (owner === "baserow") return { field: name, action: "apply", value: remote, rule: "owner_baserow" };
  return remoteIsLater ? { field: name, action: "apply", value: remote, rule: "later_wins" } : { field: name, action: "keep", rule: "later_wins" };
}

/**
 * What a write must change in Baserow: every managed field whose AgentSDR
 * value differs from what Baserow holds now (after inbound changes were
 * taken). `repair` writes every managed field.
 */
export function outboundChanges(fields: readonly { name: string }[], local: Record<string, Canonical | undefined>, remote: CanonicalValues | null, repair = false): Record<string, Canonical> {
  const out: Record<string, Canonical> = {};
  for (const { name } of fields) {
    const value = local[name];
    if (value === undefined) continue;
    if (repair || !remote || !sameValue(value, remote[name])) out[name] = value;
  }
  return out;
}

/** A person's `source` as the Leads table's "Lead Source" option (blueprints/leadsCrm.ts). */
export function leadSourceLabel(source: string | null | undefined): string {
  const value = (source ?? "").toLowerCase();
  if (value.includes("discovery")) return "Lead Discovery";
  if (value.includes("referral")) return "Referral";
  if (value.includes("baserow")) return "Baserow table";
  if (value.includes("sheet")) return "Google Sheet";
  if (value.includes("excel") || value.includes("xlsx")) return "Excel import";
  if (value.includes("csv") || value === "file") return "CSV import";
  if (value === "api" || value.startsWith("api")) return "API";
  return "Manual";
}

/* ------------------------------------------------------------ Lead Discovery */

/** "not_started" → "Not started": the option text of a status select. */
export function statusLabel(value: string | null | undefined): string | null {
  if (!value) return null;
  const words = value.replace(/_/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : null;
}

/** Contact status of a SignalHire result. */
export function contactStatusLabel(value: string | null | undefined): string | null {
  return ({ contacts_found: "Contacts found", email_only: "Email only", phone_only: "Phone only", no_contacts: "No contacts" } as Record<string, string>)[value ?? ""] ?? null;
}

/** An email verifier's answer as the Leads table's Email Status. */
export function emailStatusLabel(status: string | null | undefined): string | null {
  const value = (status ?? "").toLowerCase();
  if (!value) return null;
  if (value === "valid" || value === "role_based") return "Valid";
  if (value === "invalid" || value === "disposable" || value === "spamtrap") return "Invalid";
  if (value === "catch_all" || value === "catch-all" || value === "accept_all" || value === "risky") return "Risky";
  return "Unknown";
}

/** One keyword of a discovery campaign: "Industry · Position · Country (· filters)". */
export function keywordLabel(spec: { industry?: string; position?: string; countryCode?: string; filters?: Record<string, string | undefined> } | null | undefined): string | null {
  if (!spec) return null;
  const filters = Object.entries(spec.filters ?? {}).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`);
  const parts = [spec.industry, spec.position, spec.countryCode, ...filters].map((p) => p?.trim()).filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

/** Each email checked, one per line: "address: status (sub-status) at time". */
export function emailChecksText(checks: readonly { email: string; status: string; subStatus?: string; checkedAt?: string }[] | null | undefined): string | null {
  if (!checks?.length) return null;
  return checks.map((c) => `${c.email}: ${c.status}${c.subStatus ? ` (${c.subStatus})` : ""}${c.checkedAt ? ` at ${c.checkedAt}` : ""}`).join("\n");
}

/** A work history, newest first as given, one role per line. */
export function experienceText(entries: readonly { title?: string; company?: string; started?: string; ended?: string; current?: boolean }[] | null | undefined): string | null {
  if (!entries?.length) return null;
  return entries.map((e) => {
    const when = [e.started, e.current ? "now" : e.ended].filter(Boolean).join(" – ");
    return [[e.title, e.company].filter(Boolean).join(" at "), when && `(${when})`].filter(Boolean).join(" ");
  }).filter(Boolean).join("\n") || null;
}

/** A research report's assessment as the Leads table's ICP Fit (Strong / Medium / Weak / Unknown). */
export function icpFitLabel(value: string | null | undefined): string | null {
  return ({ High: "Strong", Medium: "Medium", Low: "Weak", Unknown: "Unknown" } as Record<string, string>)[value ?? ""] ?? null;
}

/**
 * Blueprints: the tables and fields AgentSDR expects in each Baserow
 * workspace (Phase 2 of docs/baserow-cloud/plan.md, §4 and §10). One
 * blueprint per workspace purpose, versioned. A blueprint drives three
 * things, so they can never disagree:
 *  - the Kuma prompt a person pastes into Baserow (kuma.ts);
 *  - the structure check that compares a live database with it (structure.ts);
 *  - Fix automatically, which creates what is missing (structure.server.ts).
 *
 * Client-safe and pure: no database, no network.
 */

export type FieldKind =
  | "text" | "long_text" | "email" | "url" | "phone"
  | "number" | "boolean" | "date" | "datetime"
  | "single_select" | "multiple_select" | "link"
  | "created_on" | "last_modified";

/** Who decides a field's value when both sides change it (plan §5). */
export type FieldOwner = "agentsdr" | "baserow" | "both";

export type BlueprintField = {
  /** Stable logical key (snake case of the name); the registry stores it. */
  key: string;
  /** Exact Baserow field name. */
  name: string;
  kind: FieldKind;
  /** number: decimal places (0 = whole numbers). */
  decimals?: number;
  /** single / multiple select: the options AgentSDR writes (an empty list: "no options yet"). */
  options?: readonly string[];
  /** link: the blueprint table name it points at, and whether a row may link several. */
  link?: { table: string; multiple: boolean };
  /** Shown in brackets after the type in the Kuma prompt. */
  note?: string;
  /** Sync cannot work on the table without it (identity fields and the primary field). */
  required: boolean;
  owner: FieldOwner;
  /** The four system fields every synced table ends with. */
  system?: boolean;
  /** Other Baserow types that work just as well (the Social table predates the blueprints). */
  accepts?: readonly string[];
};

/** May a customer add rows to this table by hand in Baserow (plan §4)? */
export type CustomerCreates = "yes" | "validated" | "draft" | "no";
export type SyncDirection = "push" | "pull" | "both";

export type BlueprintTable = {
  key: string;
  name: string;
  /** One line under the table header in the Kuma prompt. */
  note?: string;
  direction: SyncDirection;
  customerCreates: CustomerCreates;
  /** A table the workspace may leave out (Social's Dispatches). */
  optional?: boolean;
  /** Social's content table: built by n8n, so the prompt only adds fields to it. */
  extendOnly?: boolean;
  fields: readonly BlueprintField[];
};

export type BlueprintPurpose = "access" | "leads_crm" | "campaigns" | "social";

export type Blueprint = {
  purpose: BlueprintPurpose;
  /** Bumped on every change; additive upgrades are recorded in baserow_schema_migrations. */
  version: string;
  workspaceName: string;
  /** The database the blueprint's tables live in (null: the Social database is whatever n8n uses). */
  databaseName: string | null;
  /** Fix automatically may create and complete tables here (false: check only). */
  fixable: boolean;
  /** Extra sentences in the Kuma prompt, after the common rules. */
  promptNotes?: readonly string[];
  /** Tables in creation order: linked tables first. */
  tables: readonly BlueprintTable[];
  /** What each version added (Phase 11): shown when a workspace is behind, applied by an upgrade (additive only). */
  changes?: readonly { version: string; notes: readonly string[] }[];
};

/** "2" > "1", "1.10" > "1.9"; versions are dot-separated numbers. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** The notes of every version after `from` up to the blueprint's own; null when the workspace is current. */
export function pendingUpgrade(blueprint: Pick<Blueprint, "version" | "changes">, from: string | null): { from: string | null; to: string; notes: string[] } | null {
  if (from === null || compareVersions(from, blueprint.version) >= 0) return null;
  const notes = (blueprint.changes ?? []).filter((c) => compareVersions(c.version, from) > 0 && compareVersions(c.version, blueprint.version) <= 0).flatMap((c) => c.notes);
  return { from, to: blueprint.version, notes };
}

/* ---------------------------------------------------------------- builders */

export const fieldKey = (name: string) =>
  name.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

type Extra = Partial<Pick<BlueprintField, "note" | "required" | "owner" | "accepts">>;

const make = (name: string, kind: FieldKind, extra: Extra & Partial<BlueprintField> = {}): BlueprintField => ({
  key: fieldKey(name), name, kind, required: false, owner: "agentsdr", ...extra,
});

export const text = (name: string, extra?: Extra) => make(name, "text", extra);
export const longText = (name: string, extra?: Extra) => make(name, "long_text", extra);
export const email = (name: string, extra?: Extra) => make(name, "email", extra);
export const url = (name: string, extra?: Extra) => make(name, "url", extra);
export const phone = (name: string, extra?: Extra) => make(name, "phone", extra);
export const int = (name: string, extra?: Extra) => make(name, "number", { decimals: 0, ...extra });
export const decimal = (name: string, decimals: number, extra?: Extra) => make(name, "number", { decimals, ...extra });
export const bool = (name: string, extra?: Extra) => make(name, "boolean", extra);
export const date = (name: string, extra?: Extra) => make(name, "date", extra);
export const datetime = (name: string, extra?: Extra) => make(name, "datetime", extra);
export const select = (name: string, options: readonly string[], extra?: Extra) => make(name, "single_select", { options, ...extra });
export const multi = (name: string, options: readonly string[], extra?: Extra) => make(name, "multiple_select", { options, ...extra });
export const link = (name: string, table: string, multiple: boolean, extra?: Extra) => make(name, "link", { link: { table, multiple }, ...extra });

/** `AgentSDR ID`, `AgentSDR Version`, `Created At`, `Updated At`: the end of every synced table. */
export const systemFields = (): BlueprintField[] => [
  make("AgentSDR ID", "text", { required: true, system: true }),
  make("AgentSDR Version", "number", { decimals: 0, required: true, system: true }),
  make("Created At", "created_on", { system: true, owner: "baserow" }),
  make("Updated At", "last_modified", { system: true, owner: "baserow" }),
];

/** An append-only log has only `AgentSDR ID` and `Created At`. */
export const appendOnlySystemFields = (): BlueprintField[] => [
  make("AgentSDR ID", "text", { required: true, system: true }),
  make("Created At", "created_on", { system: true, owner: "baserow" }),
];

/** A table: its first field is the primary one, which is always required. */
export function table(name: string, spec: Omit<BlueprintTable, "key" | "name" | "fields">, fields: BlueprintField[]): BlueprintTable {
  const [primary, ...rest] = fields;
  return { key: fieldKey(name), name, ...spec, fields: [{ ...primary, required: true }, ...rest] };
}

/* ------------------------------------------------------------ Baserow types */

/** The Baserow field type a kind is created as. */
export const BASEROW_TYPE: Record<FieldKind, string> = {
  text: "text", long_text: "long_text", email: "email", url: "url", phone: "phone_number",
  number: "number", boolean: "boolean", date: "date", datetime: "date",
  single_select: "single_select", multiple_select: "multiple_select", link: "link_row",
  created_on: "created_on", last_modified: "last_modified",
};

/**
 * Types that hold the same values well enough for sync to work, though not
 * as the blueprint asks (an email in a text field cannot be validated by
 * Baserow, but AgentSDR validates before it writes).
 */
export const COMPATIBLE_TYPES: Partial<Record<FieldKind, readonly string[]>> = {
  email: ["text"],
  url: ["text"],
  phone: ["text"],
  long_text: ["text"],
};

const SELECT_COLORS = ["blue", "green", "orange", "red", "dark-blue", "dark-green", "dark-orange", "dark-red", "light-blue", "light-green", "light-orange", "light-red"];

/** The body of Baserow's create / update field request for a blueprint field. `linkTableId` is required for links. */
export function fieldSpec(field: BlueprintField, linkTableId?: number): Record<string, unknown> {
  const base = { name: field.name, type: BASEROW_TYPE[field.kind] };
  switch (field.kind) {
    case "number": return { ...base, number_decimal_places: field.decimals ?? 0, number_negative: false };
    case "date": return { ...base, date_include_time: false, date_format: "ISO" };
    case "datetime":
    case "created_on":
    case "last_modified": return { ...base, date_include_time: true, date_format: "ISO", date_time_format: "24" };
    case "single_select":
    case "multiple_select": return { ...base, select_options: selectOptions(field.options ?? []) };
    case "link":
      if (!linkTableId) throw new Error(`fieldSpec: link "${field.name}" needs its table id`);
      return { ...base, link_row_table_id: linkTableId, has_related_field: true, link_row_multiple_relationships: field.link?.multiple ?? true };
    default: return base;
  }
}

export function selectOptions(values: readonly string[], offset = 0): { value: string; color: string }[] {
  return values.map((value, index) => ({ value, color: SELECT_COLORS[(index + offset) % SELECT_COLORS.length] }));
}

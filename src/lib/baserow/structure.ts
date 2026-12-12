import type { BaserowFieldDetail } from "./client";
import { BASEROW_TYPE, COMPATIBLE_TYPES, type Blueprint, type BlueprintField, type BlueprintTable } from "./blueprints/types";

/**
 * The structure check (Phase 2, plan §10): compares a live Baserow database
 * with a blueprint, and plans what Fix automatically may do about it. Pure:
 * structure.server.ts reads Baserow and the registry, and applies the plan.
 *
 * Matching: a table or field the registry already knows is found by its
 * Baserow id, so renaming it in Baserow changes nothing; otherwise by exact
 * name, then by name ignoring case and spaces at the ends. Fields that are
 * not in the blueprint are the customer's and are never touched (a link
 * Baserow added on the other side of one of ours is shown as "related").
 *
 * Fix automatically only adds: missing tables, missing fields, missing select
 * options. It changes a field's type only where no data can be lost: the
 * Created At / Updated At fields (Baserow computes their values), more
 * decimal places, a date gaining its time, a single link allowed to stay
 * single — or any change on a table that has no rows yet. It never deletes,
 * renames or rewrites anything else; those are reported for a person.
 */

export type LiveTable = { id: number; name: string; fields: BaserowFieldDetail[]; rowCount: number | null };
export type LiveDatabase = { id: number; name: string; tables: LiveTable[] };
/** Baserow ids the registry already holds, by table key and by `tableKey/fieldKey`. */
export type RegisteredIds = { tables: Map<string, number>; fields: Map<string, number> };

export type FieldStatus = "ok" | "compatible" | "missing" | "wrong_type" | "missing_options" | "wrong_link";
export type TableStatus = "ok" | "missing_fields" | "broken" | "missing";
export type StructureStatus = "ok" | "missing_fields" | "broken" | "missing" | "unchecked";

export type FieldResult = {
  key: string;
  name: string;
  required: boolean;
  status: FieldStatus;
  baserowFieldId: number | null;
  /** The live field's name when it differs (renamed in Baserow). */
  actualName: string | null;
  actualType: string | null;
  detail: string | null;
  /** Select options the field lacks. */
  missingOptions?: string[];
  /** Why changing this field to the blueprint's type cannot lose data, whatever the table holds. */
  lossless?: string;
};

export type ExtraField = { id: number; name: string; type: string; related: boolean };

export type TableResult = {
  key: string;
  name: string;
  optional: boolean;
  status: TableStatus;
  baserowTableId: number | null;
  actualName: string | null;
  rowCount: number | null;
  fields: FieldResult[];
  extras: ExtraField[];
  /** Problems reported by a check other than the blueprint's (Social's mapping check). */
  problems?: string[];
};

export type StructureResult = {
  purpose: Blueprint["purpose"];
  blueprintVersion: string;
  databaseId: number | null;
  status: StructureStatus;
  tables: TableResult[];
  counts: { ok: number; compatible: number; missing: number; wrong: number };
};

const norm = (s: string) => s.trim().toLowerCase();

function findTable(table: BlueprintTable, live: LiveTable[], registered: RegisteredIds, taken: Set<number>): LiveTable | null {
  const id = registered.tables.get(table.key);
  const byId = id ? live.find((t) => t.id === id) : undefined;
  if (byId) return byId;
  const free = live.filter((t) => !taken.has(t.id));
  return free.find((t) => t.name === table.name) ?? free.find((t) => norm(t.name) === norm(table.name)) ?? null;
}

function findField(tableKey: string, field: BlueprintField, live: BaserowFieldDetail[], registered: RegisteredIds, taken: Set<number>): BaserowFieldDetail | null {
  const id = registered.fields.get(`${tableKey}/${field.key}`);
  const byId = id ? live.find((f) => f.id === id) : undefined;
  if (byId) return byId;
  const free = live.filter((f) => !taken.has(f.id));
  return free.find((f) => f.name === field.name) ?? free.find((f) => norm(f.name) === norm(field.name)) ?? null;
}

const LABEL: Record<string, string> = {
  text: "single line text", long_text: "long text", email: "email", url: "URL", phone_number: "phone number", number: "number",
  boolean: "boolean", date: "date", single_select: "single select", multiple_select: "multiple select", link_row: "link",
  created_on: "created on", last_modified: "last modified", autonumber: "autonumber", file: "file", formula: "formula", lookup: "lookup",
};
const label = (type: string) => LABEL[type] ?? type;

/** Compares one live field with its blueprint field. `tableIds` maps blueprint table names to live table ids. */
type Compared = Pick<FieldResult, "status" | "detail" | "missingOptions" | "lossless">;

export function compareField(field: BlueprintField, live: BaserowFieldDetail, tableIds: Map<string, number>): Compared {
  if (field.kind === "created_on" || field.kind === "last_modified") {
    const ok = live.type === BASEROW_TYPE[field.kind];
    return ok ? { status: "ok", detail: null }
      : { status: "wrong_type", detail: `${label(live.type)} instead of ${label(BASEROW_TYPE[field.kind])}`, lossless: "Baserow computes this value" };
  }
  const expected = BASEROW_TYPE[field.kind];
  if (live.type !== expected) {
    if (field.accepts?.includes(live.type)) return { status: "ok", detail: null };
    if (COMPATIBLE_TYPES[field.kind]?.includes(live.type)) {
      return { status: "compatible", detail: `${label(live.type)} instead of ${label(expected)}; works, but Baserow will not validate it` };
    }
    return { status: "wrong_type", detail: `${label(live.type)} instead of ${label(expected)}` };
  }
  switch (field.kind) {
    case "number": {
      const places = live.number_decimal_places ?? 0;
      const want = field.decimals ?? 0;
      return places === want ? { status: "ok", detail: null }
        : { status: "wrong_type", detail: `${places} decimal places instead of ${want}`, ...(want > places ? { lossless: "more decimal places keep every value" } : {}) };
    }
    case "date":
    case "datetime": {
      const wantsTime = field.kind === "datetime";
      if (field.accepts?.length || live.date_include_time === undefined || Boolean(live.date_include_time) === wantsTime) return { status: "ok", detail: null };
      return wantsTime
        ? { status: "wrong_type", detail: "date without a time; expected date with time", lossless: "adding a time keeps every date" }
        : { status: "wrong_type", detail: "date with a time; expected a date only" };
    }
    case "single_select":
    case "multiple_select": {
      const have = new Set((live.select_options ?? []).map((o) => o.value));
      const missing = (field.options ?? []).filter((o) => !have.has(o));
      return missing.length ? { status: "missing_options", detail: `missing options: ${missing.join(", ")}`, missingOptions: missing } : { status: "ok", detail: null };
    }
    case "link": {
      const target = field.link ? tableIds.get(field.link.table) : undefined;
      if (!target) return { status: "wrong_link", detail: `the table "${field.link?.table}" it links to is missing` };
      if (live.link_row_table_id !== target) return { status: "wrong_link", detail: `links to another table, not "${field.link?.table}"` };
      if (field.link?.multiple === false && live.link_row_multiple_relationships !== false) {
        return { status: "compatible", detail: "allows several linked rows; one is expected", lossless: "existing links are kept; only new rows are limited to one" };
      }
      return { status: "ok", detail: null };
    }
    default:
      return { status: "ok", detail: null };
  }
}

/**
 * What the sync needs of a live field before it reads or writes it (Phase 11,
 * plan §10): null when it can be synced; otherwise why not. A required field
 * with a problem pauses its table; any other is left out of the sync until
 * fixed, so a missing or retyped field is never read as "emptied in Baserow".
 */
export function liveFieldProblem(field: BlueprintField, live: BaserowFieldDetail | undefined): string | null {
  if (!live) return "missing in Baserow";
  const expected = BASEROW_TYPE[field.kind];
  if (live.type === expected || field.accepts?.includes(live.type) || COMPATIBLE_TYPES[field.kind]?.includes(live.type)) return null;
  return `${label(live.type)} instead of ${label(expected)}`;
}

const BREAKING: FieldStatus[] = ["missing", "wrong_type", "wrong_link"];

export function compareStructure(blueprint: Blueprint, database: LiveDatabase | null, registered: RegisteredIds): StructureResult {
  const takenTables = new Set<number>();
  const matched = new Map<string, LiveTable>();
  for (const table of blueprint.tables) {
    const live = database ? findTable(table, database.tables, registered, takenTables) : null;
    if (live) {
      takenTables.add(live.id);
      matched.set(table.key, live);
    }
  }
  const tableIds = new Map(blueprint.tables.flatMap((t) => (matched.get(t.key) ? [[t.name, matched.get(t.key)!.id] as const] : [])));
  /** Blueprint links as "from table → to table" pairs, to recognise Baserow's reverse links. */
  const linkPairs = new Set(blueprint.tables.flatMap((t) => t.fields.filter((f) => f.link).map((f) => `${f.link!.table}\u0000${t.name}`)));
  const nameById = new Map(blueprint.tables.flatMap((t) => (matched.get(t.key) ? [[matched.get(t.key)!.id, t.name] as const] : [])));

  const counts = { ok: 0, compatible: 0, missing: 0, wrong: 0 };
  const tables: TableResult[] = blueprint.tables.map((table) => {
    const live = matched.get(table.key) ?? null;
    if (!live) {
      const fields = table.fields.map((f): FieldResult => ({
        key: f.key, name: f.name, required: f.required, status: "missing", baserowFieldId: null, actualName: null, actualType: null, detail: null,
      }));
      if (!table.optional) counts.missing += fields.length;
      return {
        key: table.key, name: table.name, optional: Boolean(table.optional), status: "missing", baserowTableId: null, actualName: null, rowCount: null, fields, extras: [],
      };
    }
    const takenFields = new Set<number>();
    const fields = table.fields.map((field): FieldResult => {
      const match = findField(table.key, field, live.fields, registered, takenFields);
      if (!match) {
        counts.missing++;
        return { key: field.key, name: field.name, required: field.required, status: "missing", baserowFieldId: null, actualName: null, actualType: null, detail: null };
      }
      takenFields.add(match.id);
      const compared = compareField(field, match, tableIds);
      const { status } = compared;
      if (status === "ok") counts.ok++;
      else if (status === "compatible") counts.compatible++;
      else counts.wrong++;
      return {
        key: field.key, name: field.name, required: field.required, baserowFieldId: match.id,
        actualName: match.name === field.name ? null : match.name, actualType: match.type, ...compared,
      };
    });
    const extras = live.fields.filter((f) => !takenFields.has(f.id)).map((f): ExtraField => {
      const other = f.type === "link_row" && f.link_row_table_id ? nameById.get(f.link_row_table_id) : undefined;
      return { id: f.id, name: f.name, type: f.type, related: Boolean(other && linkPairs.has(`${table.name}\u0000${other}`)) };
    });
    const status: TableStatus = fields.some((f) => f.required && BREAKING.includes(f.status)) ? "broken"
      : fields.some((f) => f.status !== "ok" && f.status !== "compatible") ? "missing_fields" : "ok";
    return {
      key: table.key, name: table.name, optional: Boolean(table.optional), status, baserowTableId: live.id,
      actualName: live.name === table.name ? null : live.name, rowCount: live.rowCount, fields, extras,
    };
  });

  const required = tables.filter((t) => !t.optional);
  const status: StructureStatus = !database ? "missing"
    : required.some((t) => t.status === "missing" || t.status === "broken") ? "broken"
      : required.some((t) => t.status === "missing_fields") || tables.some((t) => t.optional && t.status !== "missing" && t.status !== "ok") ? "missing_fields"
        : "ok";
  return { purpose: blueprint.purpose, blueprintVersion: blueprint.version, databaseId: database?.id ?? null, status, tables, counts };
}

/* --------------------------------------------------------------- fix plan */

export type FixAction =
  | { kind: "create_database"; name: string }
  | { kind: "create_table"; table: string; name: string }
  | { kind: "create_field"; table: string; field: string; name: string }
  | { kind: "add_options"; table: string; field: string; name: string; fieldId: number; options: string[] }
  | { kind: "change_type"; table: string; field: string; name: string; fieldId: number; why: string };

/** `convert`: a type difference a guided conversion can settle (Phase 11): its table key. */
export type SkippedFix = { table: string; field: string | null; name: string; reason: string; convert?: { table: string } };
export type FixPlan = { actions: FixAction[]; skipped: SkippedFix[] };

/** Why a type change on this field loses nothing, or null when it could. */
function safeChange(f: FieldResult, rowCount: number | null): string | null {
  return f.lossless ?? (rowCount === 0 ? "the table has no rows yet" : null);
}

/**
 * What Fix automatically will do for a checked structure. Tables first (in
 * blueprint order, so links can be made), then plain fields, then links,
 * then options and type changes.
 */
export function planFix(blueprint: Blueprint, result: StructureResult): FixPlan {
  const actions: FixAction[] = [];
  const skipped: SkippedFix[] = [];
  if (!blueprint.fixable) return { actions, skipped };
  if (result.status === "missing" && blueprint.databaseName) actions.push({ kind: "create_database", name: blueprint.databaseName });
  const tables = blueprint.tables.map((t) => ({ table: t, result: result.tables.find((r) => r.key === t.key)! }));

  for (const { table, result: r } of tables) {
    if (r.status === "missing" && !table.optional) actions.push({ kind: "create_table", table: table.key, name: table.name });
  }
  const creates = (links: boolean) => {
    for (const { table, result: r } of tables) {
      if (r.status === "missing" && table.optional) continue;
      for (const [index, field] of table.fields.entries()) {
        const f = r.fields.find((x) => x.key === field.key)!;
        // A table created here gets its first field as the primary field.
        if (r.status === "missing" && index === 0) continue;
        if (f.status === "missing" && (field.kind === "link") === links) actions.push({ kind: "create_field", table: table.key, field: field.key, name: field.name });
      }
    }
  };
  creates(false);
  creates(true);

  for (const { table, result: r } of tables) {
    for (const field of table.fields) {
      const f = r.fields.find((x) => x.key === field.key)!;
      if (r.status === "missing" && field === table.fields[0] && field.kind !== "text") {
        actions.push({ kind: "change_type", table: table.key, field: field.key, name: field.name, fieldId: 0, why: "the new table's first field" });
        continue;
      }
      if (f.baserowFieldId === null) continue;
      if (f.status === "missing_options") {
        actions.push({ kind: "add_options", table: table.key, field: field.key, name: field.name, fieldId: f.baserowFieldId, options: f.missingOptions ?? [] });
      } else if (f.status === "wrong_type" || f.status === "compatible" || f.status === "wrong_link") {
        const why = safeChange(f, r.rowCount);
        if (why) actions.push({ kind: "change_type", table: table.key, field: field.key, name: field.name, fieldId: f.baserowFieldId, why });
        else if (field.kind !== "link" && f.status !== "wrong_link") skipped.push({ table: table.name, field: field.key, name: field.name, reason: `${f.detail ?? "different type"}; the table has rows: convert it (you will see what each value becomes first)`, convert: { table: table.key } });
        else skipped.push({ table: table.name, field: field.key, name: field.name, reason: `${f.detail ?? "different type"}; the table has rows, so change it by hand in Baserow` });
      }
    }
  }
  return { actions, skipped };
}

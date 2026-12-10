/**
 * Which rows of the Baserow content table AgentSDR works with — the n8n
 * "Get Many" node's Filters and Limit, per organization
 * (social_settings.row_filter). Client-safe: no imports.
 *
 * Conditions name fields by name (rows are read with user_field_names=true)
 * and become Baserow's `filters` query parameter, so Baserow does the
 * filtering. No filter means every row, as before.
 */

export const ROW_FILTER_OPERATORS = {
  equal: { label: "Equal", needsValue: true },
  not_equal: { label: "Not equal", needsValue: true },
  contains: { label: "Contains", needsValue: true },
  contains_not: { label: "Doesn't contain", needsValue: true },
  contains_word: { label: "Contains word", needsValue: true },
  doesnt_contain_word: { label: "Doesn't contain word", needsValue: true },
  empty: { label: "Is empty", needsValue: false },
  not_empty: { label: "Is not empty", needsValue: false },
  higher_than: { label: "Higher than", needsValue: true },
  lower_than: { label: "Lower than", needsValue: true },
  boolean: { label: "Is true / false (1 or 0)", needsValue: true },
} as const;

export type RowFilterOperator = keyof typeof ROW_FILTER_OPERATORS;
export type RowFilterCondition = { field: string; op: RowFilterOperator; value: string };
export type RowFilter = { match: "AND" | "OR"; conditions: RowFilterCondition[]; limit: number | null };

export const EMPTY_ROW_FILTER: RowFilter = { match: "AND", conditions: [], limit: null };
export const ROW_FILTER_MAX_CONDITIONS = 20;
export const ROW_LIMIT_MAX = 500;

export function isRowFilterOperator(value: unknown): value is RowFilterOperator {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(ROW_FILTER_OPERATORS, value);
}

export class RowFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RowFilterError";
  }
}

/** Strict parse of what the settings form sends. Throws RowFilterError with a message for the person. */
export function parseRowFilterInput(input: unknown): RowFilter {
  if (input === null || input === undefined) return EMPTY_ROW_FILTER;
  if (typeof input !== "object") throw new RowFilterError("The row filter is not valid.");
  const raw = input as { match?: unknown; conditions?: unknown; limit?: unknown };
  const match = raw.match === "OR" ? "OR" : "AND";
  const list = raw.conditions === undefined ? [] : raw.conditions;
  if (!Array.isArray(list)) throw new RowFilterError("The row filter conditions are not valid.");
  if (list.length > ROW_FILTER_MAX_CONDITIONS) throw new RowFilterError(`Use at most ${ROW_FILTER_MAX_CONDITIONS} filters.`);
  const conditions = list.map((entry, index): RowFilterCondition => {
    const c = (entry ?? {}) as { field?: unknown; op?: unknown; value?: unknown };
    const field = typeof c.field === "string" ? c.field.trim() : "";
    if (!field || field.length > 255) throw new RowFilterError(`Filter ${index + 1}: choose a field.`);
    if (!isRowFilterOperator(c.op)) throw new RowFilterError(`Filter ${index + 1}: choose a condition.`);
    const value = c.value === undefined || c.value === null ? "" : String(c.value);
    if (value.length > 1000) throw new RowFilterError(`Filter ${index + 1}: the value is too long.`);
    if (ROW_FILTER_OPERATORS[c.op].needsValue && value.trim() === "" && c.op !== "equal" && c.op !== "not_equal") {
      throw new RowFilterError(`Filter ${index + 1}: enter a value.`);
    }
    return { field, op: c.op, value: ROW_FILTER_OPERATORS[c.op].needsValue ? value : "" };
  });
  let limit: number | null = null;
  if (raw.limit !== undefined && raw.limit !== null && raw.limit !== "") {
    const n = Number(raw.limit);
    if (!Number.isInteger(n) || n < 1 || n > ROW_LIMIT_MAX) throw new RowFilterError(`Limit is a whole number from 1 to ${ROW_LIMIT_MAX}, or blank for all rows.`);
    limit = n;
  }
  return { match, conditions, limit };
}

/** Lenient read of what is stored (never throws): anything unreadable counts as no filter. */
export function readStoredRowFilter(value: unknown): RowFilter {
  try {
    return parseRowFilterInput(value);
  } catch {
    return EMPTY_ROW_FILTER;
  }
}

/** Baserow's `filters` query parameter, or undefined when there is nothing to filter on. */
export function baserowFiltersParam(filter: RowFilter | null | undefined): string | undefined {
  if (!filter?.conditions.length) return undefined;
  return JSON.stringify({
    filter_type: filter.match,
    filters: filter.conditions.map((c) => ({ field: c.field, type: c.op, value: c.value })),
  });
}

/** Fields a filter names that the table does not have. */
export function unknownFilterFields(filter: RowFilter, fieldNames: readonly string[]): string[] {
  const known = new Set(fieldNames);
  return [...new Set(filter.conditions.map((c) => c.field).filter((field) => !known.has(field)))];
}

export function describeRowFilter(filter: RowFilter): string {
  const parts = filter.conditions.map((c) => `${c.field} ${ROW_FILTER_OPERATORS[c.op].label.toLowerCase()}${ROW_FILTER_OPERATORS[c.op].needsValue ? ` "${c.value}"` : ""}`);
  const where = parts.length ? parts.join(filter.match === "AND" ? " and " : " or ") : "all rows";
  return filter.limit ? `${where}, first ${filter.limit}` : where;
}

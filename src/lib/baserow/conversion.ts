import type { BlueprintField } from "./blueprints/types";
import type { Canonical } from "./sync/values";

/**
 * Guided conversions (Phase 11, plan §10): when a field on a table that holds
 * rows has the wrong type, each value is converted here, before anything
 * changes in Baserow, so a person sees exactly what converts and what would
 * be lost, then confirms. Pure (client-safe).
 *
 * A raw value is what Baserow's row API returns for the field's CURRENT type
 * (a select is `{ id, value }`, a link `[{ id, value }]`, a number a string).
 * The result is the canonical value for the blueprint's type (sync/values.ts):
 * what AgentSDR writes after the type change, and what it checks afterwards.
 */

export type ConversionOutcome =
  | { outcome: "empty" }
  | { outcome: "converted"; value: Exclude<Canonical, null> }
  | { outcome: "lost"; reason: string };

/** The raw value as text (select options and links by their label), or null when empty. */
export function rawText(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (Array.isArray(raw)) {
    const parts = raw.map((item) => (item && typeof item === "object" ? (item as { value?: unknown }).value : item)).map((v) => String(v ?? "").trim()).filter(Boolean);
    return parts.length ? parts.join(", ") : null;
  }
  if (typeof raw === "object") return rawText((raw as { value?: unknown }).value ?? null);
  if (typeof raw === "boolean") return raw ? "true" : null;
  const text = String(raw).trim();
  return text ? text : null;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const URL_LIKE = /^(https?:\/\/)?[^\s/]+\.[^\s]+$/i;
const TRUE = new Set(["true", "yes", "y", "1", "checked", "x", "✓"]);
const FALSE = new Set(["false", "no", "n", "0", "unchecked", ""]);

function parseNumber(text: string): number | null {
  const cleaned = text.replace(/[\s,](?=\d{3}\b)/g, "").replace(/^\$|%$/g, "");
  if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parseDate(text: string): Date | null {
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00Z` : text);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Converts one value to the blueprint field's type. */
export function convertValue(field: Pick<BlueprintField, "kind" | "decimals" | "options">, raw: unknown): ConversionOutcome {
  if (typeof raw === "boolean" && field.kind === "boolean") return { outcome: "converted", value: raw };
  const text = rawText(raw);
  if (text === null) return field.kind === "boolean" && raw === false ? { outcome: "converted", value: false } : { outcome: "empty" };
  switch (field.kind) {
    case "text":
    case "long_text":
      return { outcome: "converted", value: text };
    case "email":
      return EMAIL.test(text) ? { outcome: "converted", value: text.toLowerCase() } : { outcome: "lost", reason: "not an email address" };
    case "url":
      return URL_LIKE.test(text) ? { outcome: "converted", value: text } : { outcome: "lost", reason: "not a web address" };
    case "phone":
      return (text.match(/\d/g)?.length ?? 0) >= 5 && /^[+\d\s().-]+$/.test(text) ? { outcome: "converted", value: text } : { outcome: "lost", reason: "not a phone number" };
    case "number": {
      const n = parseNumber(text);
      if (n === null) return { outcome: "lost", reason: "not a number" };
      const places = field.decimals ?? 0;
      const rounded = Number(n.toFixed(places));
      return rounded === n ? { outcome: "converted", value: rounded } : { outcome: "lost", reason: `has more than ${places} decimal place${places === 1 ? "" : "s"}` };
    }
    case "boolean": {
      const key = text.toLowerCase();
      if (TRUE.has(key)) return { outcome: "converted", value: true };
      if (FALSE.has(key)) return { outcome: "converted", value: false };
      return { outcome: "lost", reason: "not yes or no" };
    }
    case "date":
    case "datetime": {
      const date = parseDate(text);
      if (!date) return { outcome: "lost", reason: "not a date" };
      return { outcome: "converted", value: field.kind === "date" ? date.toISOString().slice(0, 10) : date.toISOString() };
    }
    case "single_select": {
      const option = (field.options ?? []).find((o) => o.toLowerCase() === text.toLowerCase());
      return option ? { outcome: "converted", value: option } : { outcome: "lost", reason: `"${text}" is not one of the options` };
    }
    case "multiple_select": {
      const parts = Array.isArray(raw) ? (raw as unknown[]).map(rawText).filter((v): v is string => Boolean(v)) : text.split(/[,;]/).map((p) => p.trim()).filter(Boolean);
      const matched = parts.map((p) => (field.options ?? []).find((o) => o.toLowerCase() === p.toLowerCase()));
      const missing = parts.filter((_, i) => !matched[i]);
      if (missing.length) return { outcome: "lost", reason: `not among the options: ${missing.join(", ")}` };
      return { outcome: "converted", value: [...new Set(matched as string[])].sort() };
    }
    case "link":
      return { outcome: "lost", reason: "a link to another table cannot be made from this value" };
    default:
      return { outcome: "lost", reason: "Baserow computes this field" };
  }
}

export type ConversionSummary = {
  total: number;
  empty: number;
  converted: number;
  lost: number;
  /** A few conversions, to show what happens to a value. */
  examples: { rowId: number; from: string; to: string }[];
  /** The values that cannot convert (first 50); all are kept in AgentSDR when the conversion runs. */
  losses: { rowId: number; value: string; reason: string }[];
};

/** Converts every row's value and sums up what would happen. */
export function summarizeConversion(field: Pick<BlueprintField, "kind" | "decimals" | "options">, rows: { id: number; raw: unknown }[]): { summary: ConversionSummary; outcomes: Map<number, ConversionOutcome> } {
  const outcomes = new Map<number, ConversionOutcome>();
  const summary: ConversionSummary = { total: rows.length, empty: 0, converted: 0, lost: 0, examples: [], losses: [] };
  for (const row of rows) {
    const result = convertValue(field, row.raw);
    outcomes.set(row.id, result);
    if (result.outcome === "empty") summary.empty++;
    else if (result.outcome === "converted") {
      summary.converted++;
      const from = rawText(row.raw) ?? "";
      const to = Array.isArray(result.value) ? result.value.join(", ") : String(result.value);
      if (summary.examples.length < 5 && from !== to) summary.examples.push({ rowId: row.id, from, to });
    } else {
      summary.lost++;
      if (summary.losses.length < 50) summary.losses.push({ rowId: row.id, value: rawText(row.raw) ?? "", reason: result.reason });
    }
  }
  return { summary, outcomes };
}

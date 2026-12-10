"use client";

import { useState } from "react";
import { RiAddLine, RiCloseLine } from "@remixicon/react";
import { buttonClass, inputClass } from "@/components/v2/controls";
import { countryCodeFor, countryName, type KeywordSpec } from "@/lib/discovery/keyword";

/** One keyword batch as edited: the country as typed, plus any filters/policy carried through untouched. */
export type KeywordRow = { id: string; industry: string; position: string; country: string;
  filters?: KeywordSpec["filters"]; policy?: KeywordSpec["policy"] };

const MAX_ROWS = 50;
let seq = 0;
const nextId = () => "kw" + ++seq;

export function keywordRows(keywords: readonly KeywordSpec[]): KeywordRow[] {
  return keywords.map((keyword) => ({ id: nextId(), industry: keyword.industry, position: keyword.position,
    country: keyword.countryCode ? countryName(keyword.countryCode) : "", filters: keyword.filters, policy: keyword.policy }));
}

/** The rows as the configuration stores them; blank rows are dropped. */
export function keywordSpecs(rows: readonly KeywordRow[]) {
  return rows.filter((row) => row.industry.trim() || row.position.trim() || row.country.trim()).map((row) => ({
    industry: row.industry.trim(), position: row.position.trim(), countryCode: countryCodeFor(row.country) ?? row.country.trim(),
    ...(row.filters ? { filters: row.filters } : {}), ...(row.policy ? { policy: row.policy } : {}),
  }));
}

/** Industry × position × country, one search batch per row, run top to bottom. */
export function KeywordRows({ rows, onChange, disabled }: {
  rows: readonly KeywordRow[]; onChange: (rows: KeywordRow[]) => void; disabled: boolean;
}) {
  const [bulk, setBulk] = useState(false);
  const [bulkText, setBulkText] = useState("");
  const update = (id: string, patch: Partial<KeywordRow>) => onChange(rows.map((row) => row.id === id ? { ...row, ...patch } : row));
  const add = () => onChange([...rows, { id: nextId(), industry: "", position: rows.at(-1)?.position ?? "", country: rows.at(-1)?.country ?? "" }]);

  function openBulk() {
    setBulkText(rows.map((row) => [row.industry, row.position, row.country].join(" | ")).join("\n"));
    setBulk(true);
  }
  function applyBulk() {
    const previous = new Map(rows.map((row) => [[row.industry, row.position, row.country].join("|"), row]));
    onChange(bulkText.split(/\r?\n/).map((line) => line.split("|").map((part) => part.trim())).filter((parts) => parts.some(Boolean))
      .slice(0, MAX_ROWS).map(([industry = "", position = "", country = ""]) => {
        const kept = previous.get([industry, position, country].join("|"));
        return { id: nextId(), industry, position, country, filters: kept?.filters, policy: kept?.policy };
      }));
    setBulk(false);
  }

  if (bulk) return <div className="space-y-2">
    <label className="block text-paragraph-sm">One keyword per line: Industry | Position | Country
      <textarea className={inputClass + " font-mono text-paragraph-xs"} rows={Math.min(14, Math.max(4, rows.length + 1))} value={bulkText}
        disabled={disabled} onChange={(event) => setBulkText(event.target.value)} placeholder={"IT services | Head of L&D | India\nBFSI | Head of Talent Development | India"} />
    </label>
    <div className="flex gap-2">
      <button type="button" className={buttonClass} disabled={disabled} onClick={applyBulk}>Apply</button>
      <button type="button" className={buttonClass} onClick={() => setBulk(false)}>Cancel</button>
    </div>
  </div>;

  return <div className="space-y-2">
    {rows.length > 0 && <div className="hidden grid-cols-[1.5rem_1fr_1fr_9rem_2rem] gap-2 px-1 text-paragraph-xs text-text-sub-600 sm:grid" aria-hidden>
      <span /><span>Industry</span><span>Position</span><span>Country</span><span />
    </div>}
    <ol className="space-y-3 sm:space-y-2">
      {rows.map((row, index) => {
        const unknownCountry = row.country.trim() !== "" && !countryCodeFor(row.country);
        return <li key={row.id} className="grid grid-cols-[1.5rem_1fr_2rem] items-start gap-2 border-b border-stroke-soft-200 pb-3 last:border-b-0 last:pb-0 sm:grid-cols-[1.5rem_1fr_1fr_9rem_2rem] sm:border-b-0 sm:pb-0">
          <span className="pt-2.5 text-right text-paragraph-xs tabular-nums text-text-soft-400">{index + 1}</span>
          <div className="col-start-2 grid gap-2 sm:contents">
            <input className={inputClass} aria-label={`Keyword ${index + 1} industry`} placeholder="Industry, e.g. IT services" maxLength={160}
              value={row.industry} disabled={disabled} onChange={(event) => update(row.id, { industry: event.target.value })} />
            <input className={inputClass} aria-label={`Keyword ${index + 1} position`} placeholder="Position, e.g. Head of L&D" maxLength={160}
              value={row.position} disabled={disabled} onChange={(event) => update(row.id, { position: event.target.value })} />
            <div>
              <input className={inputClass} aria-label={`Keyword ${index + 1} country`} placeholder="Country" maxLength={100}
                aria-invalid={unknownCountry} value={row.country} disabled={disabled} onChange={(event) => update(row.id, { country: event.target.value })} />
              {unknownCountry && <p className="mt-1 text-paragraph-xs text-error-base">Unknown country</p>}
            </div>
          </div>
          <button type="button" className="col-start-3 mt-1 grid size-8 place-items-center rounded-lg text-text-soft-400 hover:bg-bg-weak-50 hover:text-text-strong-950 disabled:opacity-40 sm:col-start-5"
            aria-label={`Remove keyword ${index + 1}`} disabled={disabled} onClick={() => onChange(rows.filter((item) => item.id !== row.id))}>
            <RiCloseLine className="size-4" aria-hidden />
          </button>
        </li>;
      })}
    </ol>
    {rows.length === 0 && <p className="rounded-lg border border-dashed border-stroke-soft-200 p-4 text-center text-paragraph-sm text-text-sub-600">
      No keywords yet. Add one, paste a list, or let the strategist suggest some.</p>}
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className={buttonClass} disabled={disabled || rows.length >= MAX_ROWS} onClick={add}><RiAddLine className="size-4" aria-hidden />Add keyword</button>
      <button type="button" className="text-paragraph-sm text-text-sub-600 underline-offset-4 hover:underline disabled:opacity-40" disabled={disabled} onClick={openBulk}>Paste a list</button>
      <span className="ml-auto text-paragraph-xs text-text-sub-600">{rows.length} of {MAX_ROWS}</span>
    </div>
  </div>;
}

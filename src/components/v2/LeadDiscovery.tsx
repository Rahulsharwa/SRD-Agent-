"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import {
  RiArrowDownSLine, RiArrowLeftSLine, RiArrowRightSLine, RiArrowUpSLine, RiBookmarkLine,
  RiBuilding2Line, RiDownload2Line, RiHistoryLine, RiInformationLine, RiLinkedinBoxLine, RiSearchLine, RiUserSearchLine,
} from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import { Field } from "@/components/settings/SettingsKit";
import {
  CRITERIA, DISCOVERY_SOURCES, EMPTY_SEARCH,
  type DiscoveryEntry, type DiscoverySource, type SearchCriteria,
} from "@/lib/v2/discovery";
import { buttonClass, inputClass, primaryClass } from "./controls";
import { SAMPLE_LEADS, type DiscoverySample } from "./discovery-samples";

const PAGE_SIZE = 5;
const panel = "rounded-xl border border-stroke-soft-200 bg-bg-white-0";
const columns = [
  ["person", "Person name"], ["jobTitle", "Job title"], ["company", "Company"], ["industry", "Industry"],
  ["location", "Location"], ["linkedin", "LinkedIn URL"], ["email", "Email"], ["verification", "Verification"], ["source", "Data source"],
] as const;
type Column = typeof columns[number][0];

const sourceName = (id: SearchCriteria["source"]) => DISCOVERY_SOURCES.find((source) => source.id === id)?.name ?? id;
const statusLabel = { connected: "Connected", configured: "Saved · test required", disconnected: "Not connected" };
const contains = (value: string, query: string) => value.toLowerCase().includes(query.trim().toLowerCase());

function matches(row: DiscoverySample, criteria: SearchCriteria) {
  return row.source === criteria.source
    && CRITERIA.every(([key]) => key === "keywords"
      ? criteria.keywords.trim().split(/\s+/).every((query) => contains(`${row.person} ${row.jobTitle} ${row.company} ${row.industry} ${row.location}`, query))
      : contains(row[key], criteria[key]));
}

function valueFor(row: DiscoverySample, key: Column) {
  if (key === "source") return sourceName(row.source);
  return key === "location" ? `${row.location}, ${row.country}` : row[key];
}

function exportPreview(rows: DiscoverySample[]) {
  const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
  const csv = [columns.map(([, label]) => quote(label)).join(","),
    ...rows.map((row) => columns.map(([key]) => quote(valueFor(row, key))).join(","))].join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "agentsdr-fictional-preview.csv";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function LeadDiscovery({ initial, sources }: {
  initial: { saved: DiscoveryEntry[]; previews: DiscoveryEntry[] }; sources: DiscoverySource[];
}) {
  const [criteria, setCriteria] = useState<SearchCriteria>(EMPTY_SEARCH);
  const [saved, setSaved] = useState(initial.saved);
  const [previews, setPreviews] = useState(initial.previews);
  const [activePreview, setActivePreview] = useState<SearchCriteria | null>(null);
  const [filter, setFilter] = useState("");
  const [verification, setVerification] = useState("");
  const [sort, setSort] = useState<{ key: Column; desc: boolean }>({ key: "person", desc: false });
  const [page, setPage] = useState(1);
  const [pending, setPending] = useState<DiscoveryEntry["kind"] | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const sample = activePreview ? SAMPLE_LEADS.filter((row) => matches(row, activePreview)) : SAMPLE_LEADS;
  const filtered = sample.filter((row) => (
    (!verification || row.verification === verification)
    && columns.some(([key]) => contains(valueFor(row, key), filter))
  )).sort((left, right) => (sort.desc ? -1 : 1) * valueFor(left, sort.key).localeCompare(valueFor(right, sort.key)));
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const current = Math.min(page, pages);
  const stats = [
    ["Discovered leads", sample.length], ["Companies", new Set(sample.map((row) => row.company)).size],
    ["Enriched contacts", sample.filter((row) => row.enriched).length],
    ["Verified emails", sample.filter((row) => row.verification === "Verified").length],
    ["Pending enrichment", sample.filter((row) => !row.enriched).length],
  ] as const;

  function update<K extends keyof SearchCriteria>(key: K, value: SearchCriteria[K]) {
    setCriteria((old) => ({ ...old, [key]: value }));
  }

  function showPreview(next: SearchCriteria | null) {
    setActivePreview(next);
    setFilter("");
    setVerification("");
    setPage(1);
  }

  async function record(kind: DiscoveryEntry["kind"]) {
    setNotice("");
    setError("");
    if (kind === "saved" && !criteria.name.trim()) { setError("Enter a search name before saving."); return; }
    setPending(kind);
    try {
      const response = await fetch("/api/lead-discovery/searches", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind, criteria }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) throw new Error(data?.error ?? "Could not save the search.");
      const entry: DiscoveryEntry = data;
      if (kind === "saved") {
        setSaved((entries) => [entry, ...entries].slice(0, 25));
        setNotice("Saved search added.");
      } else {
        setPreviews((entries) => [entry, ...entries].slice(0, 25));
        showPreview(entry.criteria);
        setNotice("Fictional results updated.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the search.");
    } finally {
      setPending(null);
    }
  }

  function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void record("preview");
  }

  return (
    <div className="mx-auto max-w-[1450px] space-y-5 px-4 py-5 sm:px-6 lg:px-8">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary-alpha-10 text-primary-base"><RiUserSearchLine className="size-5" aria-hidden /></span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-title-h5 text-text-strong-950">Lead Discovery</h1>
              <Badge.Root variant="lighter" size="medium" color="blue">Preview</Badge.Root>
            </div>
            <p className="mt-1 text-paragraph-sm text-text-sub-600">Build a search, save the criteria, and preview how results will appear.</p>
          </div>
        </div>
        <Link href="/leads" className={buttonClass}>Open leads</Link>
      </header>
      <div role="note" className="flex items-start gap-2.5 rounded-xl bg-information-lighter px-4 py-3 text-paragraph-sm text-information-dark ring-1 ring-inset ring-information-light">
        <RiInformationLine className="mt-0.5 size-4 shrink-0 text-information-base" aria-hidden />
        <p><span className="text-label-sm">Preview: results here are fictional sample data.</span> Searches and saved criteria are stored, but no real lead source is connected yet, so nothing on this page is a real person or company.</p>
      </div>
      <section aria-label="Fictional discovery overview" className="grid grid-cols-2 overflow-hidden rounded-xl border border-stroke-soft-200 bg-bg-white-0 sm:grid-cols-3 xl:grid-cols-6">
        {stats.map(([label, count]) => (
          <div className="border-b border-r border-stroke-soft-200 px-3 py-3.5 xl:border-b-0" key={label}>
            <p className="text-paragraph-xs text-text-sub-600">{label} · sample</p>
            <p className="mt-1 text-title-h6 text-text-strong-950">{count}</p>
          </div>
        ))}
        <div className="px-3 py-3.5">
          <p className="text-paragraph-xs text-text-sub-600">Last discovery activity</p>
          <p className="mt-1 text-label-sm text-text-strong-950" suppressHydrationWarning>
            {previews[0] ? `Preview · ${new Date(previews[0].createdAt).toLocaleDateString()}` : "No previews yet"}
          </p>
        </div>
      </section>

      <form onSubmit={preview} className={panel}>
        <div className="border-b border-stroke-soft-200 p-4">
          <h2 className="text-label-md text-text-strong-950">Search configuration</h2>
          <p className="mt-1 text-paragraph-sm text-text-sub-600">Previews filter fictional examples locally. Your provider settings are shown for reference.</p>
        </div>
        <fieldset disabled={Boolean(pending)} className="space-y-4 p-4">
          <Field label="Search name" htmlFor="discovery-name" optional>
            <input id="discovery-name" className={`${inputClass} sm:max-w-sm`} value={criteria.name} placeholder="Outbound prospect list" maxLength={120}
              onChange={(event) => update("name", event.target.value)} />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {CRITERIA.map(([key, label, placeholder]) => (
              <Field key={key} label={label} htmlFor={`discovery-${key}`}>
                <input id={`discovery-${key}`} className={inputClass} value={criteria[key]} placeholder={placeholder} maxLength={120}
                  onChange={(event) => update(key, event.target.value)} />
              </Field>
            ))}
          </div>
          <fieldset className="min-w-0">
            <legend className="mb-2 text-label-sm text-text-strong-950">Data source</legend>
            <div className="grid grid-cols-2 gap-2 lg:grid-cols-3 2xl:grid-cols-5">
              {DISCOVERY_SOURCES.map((source) => {
                const status = sources.find((option) => option.id === source.id)?.status ?? "disconnected";
                const Icon = source.id === "linkedin" ? RiLinkedinBoxLine : source.id === "companyenrich" ? RiBuilding2Line : RiSearchLine;
                return (
                  <div key={source.id} className={`rounded-lg border p-2.5 ${source.id === criteria.source ? "border-primary-base bg-primary-alpha-10" : "border-stroke-soft-200"}`}>
                    <label className="flex cursor-pointer items-start gap-2 text-label-sm text-text-strong-950">
                      <input type="radio" name="discovery-source" className="mt-0.5 accent-current" checked={source.id === criteria.source} onChange={() => update("source", source.id)} />
                      <Icon size={16} aria-hidden />{source.name}
                    </label>
                    <p className="mt-1.5 text-paragraph-xs text-text-sub-600">{source.description}</p>
                    <Link href={source.href} className={`mt-1 inline-block text-label-xs hover:underline ${status === "connected" ? "text-success-base" : "text-text-sub-600"}`}>
                      {statusLabel[status]}<span className="sr-only"> · {source.name} settings</span>
                    </Link>
                  </div>
                );
              })}
            </div>
          </fieldset>
          <div className="flex flex-wrap gap-2">
            <button type="submit" className={primaryClass}><RiSearchLine aria-hidden /> Preview sample results</button>
            <button type="button" className={buttonClass} onClick={() => void record("saved")}><RiBookmarkLine aria-hidden /> Save search</button>
          </div>
          <div aria-live="polite" className="text-paragraph-sm text-text-sub-600">
            {pending && <p>Saving…</p>}{notice && <p>{notice}</p>}{error && <p role="alert" className="text-error-base">{error}</p>}
          </div>
        </fieldset>
      </form>

      <section className={panel} aria-labelledby="discovery-results">
        <header className="flex flex-wrap items-start justify-between gap-3 border-b border-stroke-soft-200 p-4">
          <div>
            <h2 id="discovery-results" className="text-label-md text-text-strong-950">Results preview</h2>
            <p className="mt-1 text-paragraph-sm text-text-sub-600">Fictional people, companies, and addresses.</p>
          </div>
          <button type="button" className={buttonClass} disabled={!filtered.length} onClick={() => exportPreview(filtered)}><RiDownload2Line aria-hidden /> Export sample CSV</button>
        </header>
        <div className="flex flex-wrap gap-2 p-4">
          <input aria-label="Filter sample results" placeholder="Filter sample results…" className={`${inputClass} sm:max-w-xs`} value={filter}
            onChange={(event) => { setFilter(event.target.value); setPage(1); }} />
          <select aria-label="Verification status" value={verification} className={`${inputClass} sm:max-w-48`}
            onChange={(event) => { setVerification(event.target.value); setPage(1); }}>
            <option value="">All verification statuses</option>
            {["Verified", "Pending", "Unverified"].map((label) => <option key={label}>{label}</option>)}
          </select>
          {activePreview && <button type="button" className={buttonClass} onClick={() => showPreview(null)}>Show all samples</button>}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[960px] border-collapse text-left text-paragraph-xs">
            <thead className="bg-bg-weak-50 text-text-sub-600">
              <tr>{columns.map(([key, label]) => (
                <th scope="col" aria-sort={sort.key === key ? sort.desc ? "descending" : "ascending" : undefined} key={key} className="whitespace-nowrap px-3 py-2">
                  <button type="button" className="inline-flex items-center gap-1 font-medium hover:text-text-strong-950"
                    onClick={() => { setSort({ key, desc: sort.key === key && !sort.desc }); setPage(1); }}>
                    {label}{sort.key === key && (sort.desc ? <RiArrowDownSLine aria-hidden /> : <RiArrowUpSLine aria-hidden />)}
                  </button>
                </th>
              ))}</tr>
            </thead>
            <tbody>
              {filtered.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE).map((row) => (
                <tr key={row.email} className="border-t border-stroke-soft-200 text-text-sub-600">
                  {columns.map(([key]) => <td key={key} className={`whitespace-nowrap px-3 py-3 ${key === "person" ? "font-medium text-text-strong-950" : ""}`}>{valueFor(row, key)}</td>)}
                </tr>
              ))}
              {!filtered.length && <tr><td colSpan={columns.length} className="px-4 py-8 text-center text-paragraph-sm text-text-sub-600">No fictional results match these filters.</td></tr>}
            </tbody>
          </table>
        </div>
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-stroke-soft-200 p-3 text-paragraph-xs text-text-sub-600">
          <span>{filtered.length} sample {filtered.length === 1 ? "result" : "results"} · Page {current} of {pages}</span>
          <div className="flex gap-2">
            <button type="button" className={buttonClass} aria-label="Previous page" disabled={current === 1} onClick={() => setPage(current - 1)}><RiArrowLeftSLine aria-hidden /></button>
            <button type="button" className={buttonClass} aria-label="Next page" disabled={current === pages} onClick={() => setPage(current + 1)}><RiArrowRightSLine aria-hidden /></button>
          </div>
        </footer>
      </section>

      <div className="grid gap-4 lg:grid-cols-2">
        <SearchList type="saved" entries={saved} open={(entry) => { setCriteria(entry.criteria); setNotice("Saved search criteria loaded."); }} />
        <SearchList type="preview" entries={previews} open={(entry) => { setCriteria(entry.criteria); showPreview(entry.criteria); }} />
      </div>
    </div>
  );
}

function SearchList({ type, entries, open }: { type: DiscoveryEntry["kind"]; entries: DiscoveryEntry[]; open: (entry: DiscoveryEntry) => void }) {
  const saved = type === "saved";
  const Icon = saved ? RiBookmarkLine : RiHistoryLine;
  return (
    <section className={`${panel} p-4`}>
      <h2 className="flex items-center gap-2 text-label-md text-text-strong-950"><Icon aria-hidden />{saved ? "Saved searches" : "Preview history"}</h2>
      {entries.length ? (
        <ul className="mt-2 max-h-58 divide-y divide-stroke-soft-200 overflow-y-auto">
          {entries.map((item) => (
            <li className="flex items-center justify-between gap-2 py-2" key={item.id}>
              <div className="min-w-0 text-paragraph-sm text-text-strong-950">
                <p className="truncate">{item.criteria.name || `${sourceName(item.criteria.source)} preview`}</p>
                <p className="text-paragraph-xs text-text-sub-600" suppressHydrationWarning>{sourceName(item.criteria.source)} · {new Date(item.createdAt).toLocaleString()}</p>
              </div>
              <button type="button" className={buttonClass} onClick={() => open(item)}>Load</button>
            </li>
          ))}
        </ul>
      ) : <p className="mt-2 text-paragraph-sm text-text-sub-600">{saved ? "No saved searches yet." : "No sample previews yet."}</p>}
    </section>
  );
}

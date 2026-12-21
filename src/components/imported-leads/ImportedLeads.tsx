"use client";

import { useDialogs } from "@/components/DialogProvider";
import Link from "next/link";
import { RiFilterOffLine } from "@remixicon/react";
import { EmptyState } from "@/components/page/EmptyState";
import { useEffect, useState } from "react";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";
import { crmFields, filterFields, initialView, viewConfig, type CrmField, type Lead, type ViewConfig } from "@/lib/imported-leads/config";
import { crmApi, crmRequest, deleteImportedLeads, leadAction } from "./client";
import { LeadImport } from "./LeadImport";

type Page = { tableRef: string; rows: Lead[]; count: number; hasNext: boolean; pageSize: number };
type Saved = { name: string; view: ViewConfig };
const labelClass = "space-y-1 text-label-sm";
const panel = "rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-4 sm:p-5";

export function ImportedLeads({ queue, canImport, canResearch, viewKey }: {
  queue: boolean; canImport: boolean; canResearch: boolean; viewKey: string;
}) {
  const dialogs = useDialogs();
  const [view, setView] = useState(initialView);
  const [editing, setEditing] = useState(initialView);
  const [saved, setSaved] = useState<Saved[]>([]);
  const [name, setName] = useState("");
  const [chosen, setChosen] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Page>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [checked, setChecked] = useState<number[]>([]);
  const [showImport, setShowImport] = useState(false);
  const [progress, setProgress] = useState("");
  const [deletionNotice, setDeletionNotice] = useState("");
  const [outcomes, setOutcomes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        const raw: unknown = JSON.parse(localStorage.getItem(viewKey) ?? "[]");
        if (!Array.isArray(raw)) return;
        setSaved(raw.flatMap((item): Saved[] => {
          const parsed = viewConfig.safeParse(item?.view);
          return typeof item?.name === "string" && parsed.success ? [{ name: item.name, view: parsed.data }] : [];
        }));
      } catch { /* Unavailable browser storage leaves the default view. */ }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [viewKey]);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ view: JSON.stringify(view), page: String(page), queue: queue ? "research" : "" });
    crmRequest<Page>(`${crmApi}?${params}`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setData(result); })
      .catch((cause) => { if (!controller.signal.aborted) { setError(String(cause.message)); setData(undefined); } })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [view, page, queue, refresh]);

  function resetListState() {
    setLoading(true);
    setError("");
    setChecked([]);
  }

  function apply(next: ViewConfig) {
    resetListState();
    setRefresh((value) => value + 1);
    setView(next);
    setEditing(next);
    setPage(1);
  }

  function persist(next: Saved[]) {
    try {
      localStorage.setItem(viewKey, JSON.stringify(next));
      setSaved(next);
    } catch { setError("Browser storage is unavailable. The view could not be saved."); }
  }

  async function bulk(action: "research" | "verify") {
    setBusy(true);
    const report: string[] = [];
    for (const [index, id] of checked.entries()) {
      setProgress(`${action === "research" ? "Researching" : "Verifying"} ${index + 1} of ${checked.length}`);
      try {
        const result = await leadAction<Lead | { lead: Lead }>(id, { action });
        const lead = "lead" in result ? result.lead : result;
        report.push(`#${id} ${lead.fields.Name ?? ""} · ${lead.fields[action === "research" ? "Research Status" : "Email Verification"] ?? "Completed"}`);
      } catch (cause) {
        report.push(`#${id} · ${cause instanceof Error ? cause.message : "Operation failed."}`);
      }
    }
    setOutcomes(report);
    setProgress("");
    setBusy(false);
    resetListState();
    setRefresh((value) => value + 1);
  }

  async function removeSelected() {
    if (!checked.length || !data || busy || loading) return;
    const count = checked.length;
    const confirmed = await dialogs.confirm({
      title: `Delete ${count} imported lead${count === 1 ? "" : "s"}?`,
      description: "This removes the selected rows and their research from the connected Baserow CRM table.",
      confirmLabel: "Delete selected leads", variant: "error",
    });
    if (!confirmed) return;
    setBusy(true);
    setError("");
    setDeletionNotice("");
    try {
      const result = await deleteImportedLeads(checked, data.tableRef);
      setDeletionNotice(`Deleted ${result.deleted} imported lead${result.deleted === 1 ? "" : "s"}.`);
      if (result.deleted === data.rows.length && page > 1) setPage(page - 1);
      resetListState();
      setRefresh((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete the selected leads.");
    } finally { setBusy(false); }
  }

  return <div className="space-y-4">
    <div className="flex flex-wrap gap-2">
      {canImport && <button className={primaryClass} type="button" onClick={() => setShowImport(!showImport)}>{showImport ? "Close import" : "Import leads"}</button>}
      {canImport && <Link href="/settings/data-sources/baserow" className={buttonClass}>Baserow settings</Link>}
      {canResearch && queue && <Link href="/agent-workflows?agent=research" className={buttonClass}>Research agent settings</Link>}
    </div>
    {showImport && <LeadImport onImported={() => { resetListState(); setPage(1); setRefresh((value) => value + 1); }} />}
    <fieldset className={`${panel} space-y-3`} disabled={busy}>
      <form className="flex flex-wrap items-end gap-3" onSubmit={(event) => { event.preventDefault(); apply(editing); }}>
        <label className={`min-w-44 flex-1 ${labelClass}`}>Search leads
          <input className={inputClass} value={editing.search} maxLength={120} onChange={(event) => setEditing({ ...editing, search: event.target.value })} />
        </label>
        <label className={labelClass}>Sort by
          <select className={inputClass} value={editing.sort} onChange={(event) => setEditing({ ...editing, sort: event.target.value as CrmField })}>
            {crmFields.map((field) => <option key={field}>{field}</option>)}
          </select>
        </label>
        <label className={labelClass}>Direction
          <select className={inputClass} value={String(editing.descending)} onChange={(event) => setEditing({ ...editing, descending: event.target.value === "true" })}>
            <option value="false">Ascending</option><option value="true">Descending</option>
          </select>
        </label>
        <button type="submit" className={buttonClass}>Apply</button>
        <button type="button" className="h-9 rounded-lg px-2.5 text-label-sm text-text-sub-600 hover:bg-bg-weak-50 hover:text-text-strong-950 focus-visible:ring-2 focus-visible:ring-primary-base" onClick={() => { setChosen(""); apply(initialView); }}>Reset</button>
      </form>
      <div className="grid gap-3 lg:grid-cols-3">
        <details className="space-y-2">
          <summary className="cursor-pointer py-1 text-label-sm">Filters {Object.values(editing.filters).filter(Boolean).length ? `· ${Object.values(editing.filters).filter(Boolean).length}` : ""}</summary>
          <div className="grid gap-2 sm:grid-cols-2">
            {filterFields.map((field) => <label className={labelClass} key={field}>{field}
              <input className={inputClass} value={editing.filters[field] ?? ""} maxLength={120} onChange={(event) =>
                setEditing({ ...editing, filters: { ...editing.filters, [field]: event.target.value } })} />
            </label>)}
          </div>
        </details>
        <details className="space-y-2">
          <summary className="cursor-pointer py-1 text-label-sm">Visible columns</summary>
          <div className="grid grid-cols-2 gap-1 text-paragraph-xs md:grid-cols-3">
            {crmFields.map((field) => <label className="flex min-h-6 items-center gap-1.5" key={field}>
              <input type="checkbox" checked={editing.columns.includes(field)} disabled={editing.columns.length === 1 && editing.columns.includes(field)}
                onChange={(event) => setEditing({ ...editing, columns: event.target.checked ? [...editing.columns, field] : editing.columns.filter((item) => item !== field) })} />{field}
            </label>)}
          </div>
        </details>
      <details className="space-y-2">
        <summary className="cursor-pointer py-1 text-label-sm">Saved views{saved.length ? ` (${saved.length})` : ""}</summary>
      <div className="flex flex-wrap items-end gap-3">
        <label className={labelClass}>Saved views
          <select className={inputClass} value={chosen} onChange={(event) => {
            setChosen(event.target.value);
            const next = saved.find((item) => item.name === event.target.value);
            if (next) apply(next.view);
          }}>
            <option value="">Choose a view</option>{saved.map((item) => <option key={item.name}>{item.name}</option>)}
          </select>
        </label>
        <label className={labelClass}>View name
          <input value={name} className={inputClass} maxLength={60} onChange={(event) => setName(event.target.value)} />
        </label>
        <button type="button" className={buttonClass} disabled={!name.trim()} onClick={() => {
          const title = name.trim();
          persist([...saved.filter((item) => item.name !== title), { name: title, view: editing }]);
          setChosen(title);
          setName("");
          apply(editing);
        }}>Save view</button>
        {chosen && <button type="button" className={buttonClass} onClick={() => { persist(saved.filter((item) => item.name !== chosen)); setChosen(""); }}>Remove saved view</button>}
      </div>
      </details>
      </div>
    </fieldset>
    <div aria-live="polite" className="space-y-2 text-paragraph-sm">
      {error && <p className="rounded-lg bg-error-lighter px-3 py-2 text-error-dark ring-1 ring-inset ring-error-light" role="alert">{error}</p>}
      {error && canImport && <p>Use the <a className="underline" href={`${crmApi}/import?template=1`} download>CRM table template</a> to set up the selected Baserow table.</p>}
      {loading && <p role="status" className="text-text-sub-600">Loading leads…</p>}
      {progress && <p role="status">{progress}</p>}
      {deletionNotice && <p role="status">{deletionNotice}</p>}
      {!!outcomes.length && <details className={panel} open><summary className="cursor-pointer py-1 text-label-sm">Bulk operation results</summary>
        <ul className="mt-2 list-inside list-disc">{outcomes.map((item) => <li key={item}>{item}</li>)}</ul>
      </details>}
    </div>
    {data && <section aria-busy={loading || undefined} className={`overflow-hidden rounded-xl bg-bg-white-0 ring-1 ring-inset ring-stroke-soft-200 transition-opacity ${loading ? "opacity-60" : ""}`}>
      <div className="flex flex-wrap items-center gap-2 border-b border-stroke-soft-200 p-3">
        <p className="mr-auto text-label-sm">{data.count.toLocaleString()} leads{checked.length ? ` · ${checked.length} selected` : ""}</p>
        {canResearch && <button type="button" className={buttonClass} disabled={!checked.length || busy || loading} title={checked.length ? undefined : "Select leads in the table first"} onClick={() => void bulk("research")}>Research selected</button>}
        {canImport && <button type="button" className={buttonClass} disabled={!checked.length || busy || loading} title={checked.length ? undefined : "Select leads in the table first"} onClick={() => void bulk("verify")}>Verify selected</button>}
        {canImport && checked.length > 0 && <button type="button" className={`${buttonClass} text-error-base`} disabled={busy || loading} onClick={() => void removeSelected()}>Delete selected</button>}
      </div>
      {data.rows.length ? <div className="overflow-x-auto">
        <table className="w-full text-left text-paragraph-sm">
          <thead className="bg-bg-weak-50 text-label-xs text-text-sub-600"><tr>
            {(canResearch || canImport) && <th className="px-3 py-2">
              <input type="checkbox" aria-label="Select all leads on this page" disabled={busy || loading} checked={checked.length === data.rows.length}
                onChange={(event) => setChecked(event.target.checked ? data.rows.map(({ id }) => id) : [])} />
            </th>}
            {!view.columns.includes("Name") && <th className="px-3 py-2">Lead</th>}
            {view.columns.map((field) => <th className="min-w-24 px-3 py-2" key={field}>{field}</th>)}
          </tr></thead>
          <tbody>{data.rows.map(({ id, fields }) => <tr className="border-t border-stroke-soft-200 align-top hover:bg-bg-weak-50" key={id}>
            {(canResearch || canImport) && <td className="px-3 py-2"><input type="checkbox" aria-label={`Select ${fields.Name || id}`} disabled={busy || loading}
              checked={checked.includes(id)} onChange={(event) => setChecked(event.target.checked ? [...checked, id] : checked.filter((value) => value !== id))} /></td>}
            {!view.columns.includes("Name") && <td className="px-3 py-2"><Link className="underline" href={`/imported-leads/${id}`}>#{id}</Link></td>}
            {view.columns.map((field) => <td className="max-w-60 px-3 py-2" key={field}>
              {field === "Name" ? <Link className="text-label-sm text-text-strong-950 underline-offset-2 hover:underline" href={`/imported-leads/${id}`}>{fields.Name || `Lead #${id}`}</Link>
                : <span className="line-clamp-2 break-words">{fields[field] || "—"}</span>}
            </td>)}
          </tr>)}</tbody>
        </table>
      </div> : <EmptyState compact icon={RiFilterOffLine} title={queue ? "No leads in the research queue" : "No leads match this view"}
        description={queue ? "Leads waiting for research, or whose research was partial or failed, show up here." : "Change the search or filters, or reset the view."}
        action={queue ? undefined : <button type="button" className={buttonClass} onClick={() => { setChosen(""); apply(initialView); }}>Reset view</button>} />}
      <div className="flex justify-end gap-2 border-t border-stroke-soft-200 p-3">
        <button className={buttonClass} disabled={page === 1 || loading || busy} onClick={() => { resetListState(); setPage(page - 1); }}>Previous</button>
        <span className="self-center text-paragraph-xs">Page {page}</span>
        <button className={buttonClass} disabled={!data.hasNext || loading || busy} onClick={() => { resetListState(); setPage(page + 1); }}>Next</button>
      </div>
    </section>}
  </div>;
}

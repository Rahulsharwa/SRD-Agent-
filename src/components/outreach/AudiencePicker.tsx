"use client";

import { useEffect, useState } from "react";
import { RiUserAddLine } from "@remixicon/react";
import * as Modal from "@/components/alignui/modal";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";
import type { AssignmentResult } from "@/lib/leads/campaignAssignments";

type Candidate = { id: string; name?: string; email?: string; company?: string };
type Page = { rows: Candidate[]; total: number; pageSize: number; tableRef?: string; saved: { id: string; name: string }[] };

export function AudiencePicker({ campaignId, onClose, onAdded }: {
  campaignId: string; onClose: () => void; onAdded: (result: AssignmentResult) => void;
}) {
  const [q, setQuery] = useState("");
  const [source, setSource] = useState("people");
  const [crmCategory, setCategory] = useState("");
  const [discovery, setDiscovery] = useState("");
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<Page>({ rows: [], total: 0, pageSize: 50, saved: [] });
  const [picked, setPicked] = useState(new Set<string>());
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState("");
  const [error, setError] = useState("");
  const url = `/api/outreach/campaigns/${campaignId}/people`;
  const key = new URLSearchParams({ q: q.trim(), source, page: String(page),
    ...(crmCategory ? { crmCategory } : {}), ...(discovery ? { discovery } : {}) }).toString();

  function reset() {
    setPage(1); setPicked(new Set()); setAll(false); setLoaded("");
  }
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`${url}?${key}`, { signal: controller.signal });
        const data: Page & { error?: string } = await response.json();
        if (!response.ok) throw new Error(data.error);
        if (controller.signal.aborted) return;
        setResult((previous) => ({ ...data, saved: data.saved.length ? data.saved : previous.saved }));
        setLoaded(key); setError("");
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load people.");
      }
    }, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [url, key]);

  const available = result.rows.filter((item) => item.email);
  const selected = (id: string) => all ? !picked.has(id) : picked.has(id);
  const selectPage = available.some((item) => !selected(item.id));
  const count = all ? Math.max(0, result.total - picked.size) : picked.size;
  const max = source === "baserow" ? 200 : 5000;

  function mark(ids: string[], checked: boolean) {
    setPicked((previous) => {
      const next = new Set(previous);
      for (const id of ids) {
        if (checked !== all) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  async function add() {
    setBusy(true); setError("");
    try {
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filter: { q: q.trim(), source, crmCategory: crmCategory || undefined, discovery: discovery || undefined, tableRef: source === "baserow" ? result.tableRef : undefined },
          selection: all ? { all: true, except: [...picked] } : { ids: [...picked] } }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      onAdded(data); onClose();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not add people."); }
    finally { setBusy(false); }
  }

  return <Modal.Root open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
    <Modal.Content size="max-w-2xl" className="max-h-[85vh]">
      <Modal.Header icon={RiUserAddLine}><Modal.Title>Add People</Modal.Title><Modal.Description>
        Choose your audience. Duplicate, invalid and suppressed recipients are skipped when added.
      </Modal.Description></Modal.Header>
      <div className="grid gap-2 px-5 pb-3 sm:grid-cols-2">
        <label>Source<select className={inputClass} value={source} disabled={busy} onChange={(event) => {
          setSource(event.target.value); setDiscovery(""); setCategory(""); reset();
        }}><option value="people">People and CRM</option><option value="baserow">Imported Leads · Baserow</option></select></label>
        <label>Search<input className={inputClass} type="search" value={q} disabled={busy} onChange={(event) => { setQuery(event.target.value); reset(); }} /></label>
        {source === "people" && <>
          <label>CRM category<select className={inputClass} value={crmCategory} disabled={busy} onChange={(event) => { setCategory(event.target.value); reset(); }}>
            <option value="">All categories</option><option value="interested">Interested</option><option value="customer">Customer</option>
            <option value="not_interested">Not interested</option><option value="other">Other</option>
          </select></label>
          <label>Saved Discovery search<select className={inputClass} value={discovery} disabled={busy} onChange={(event) => { setDiscovery(event.target.value); reset(); }}>
            <option value="">None</option>{result.saved.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
          </select></label>
        </>}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-y border-stroke-soft-200 px-5 py-2">
        <button className={buttonClass} disabled={busy || loaded !== key || !available.length} onClick={() => mark(available.map(({ id }) => id), selectPage)}>
          {selectPage ? "Select current page" : "Deselect current page"}
        </button>
        <button className={buttonClass} disabled={busy || loaded !== key || !result.total || result.total > max}
          onClick={() => { setPicked(new Set()); setAll(true); }}>Select all {result.total} matching</button>
        <button className={buttonClass} disabled={busy || !count} onClick={() => { setPicked(new Set()); setAll(false); }}>Clear selection</button>
      </div>
      <Modal.Body className="min-h-36 space-y-1 p-3">
        {loaded !== key && !error ? <p>Loading people…</p> : loaded === key && (result.rows.length ? result.rows.map((row) =>
          <label key={row.id} className="flex items-center gap-3 rounded-lg px-3 py-2 hover:bg-bg-weak-50">
            <input type="checkbox" disabled={busy || !row.email} checked={Boolean(row.email && selected(row.id))} onChange={(event) => mark([row.id], event.target.checked)} />
            <span><span className="block text-label-sm">{row.name || row.email || "Unnamed contact"}</span>
              <span className="text-paragraph-xs text-text-sub-600">{[row.email, row.company].filter(Boolean).join(" · ")}</span></span>
          </label>) : <p>No matching contacts.</p>)}
        {error && <p className="text-error-base" role="alert">{error}</p>}
      </Modal.Body>
      <Modal.Footer>
        <button className={buttonClass} disabled={busy || page <= 1} onClick={() => setPage(page - 1)}>Previous</button>
        <span className="text-paragraph-xs">Page {page} of {Math.max(1, Math.ceil(result.total / result.pageSize))}</span>
        <button className={buttonClass} disabled={busy || page * result.pageSize >= result.total} onClick={() => setPage(page + 1)}>Next</button>
        <button className={primaryClass} disabled={busy || !count || count > max || loaded !== key} onClick={() => void add()}>{busy ? "Adding…" : `Add ${count}`}</button>
      </Modal.Footer>
    </Modal.Content>
  </Modal.Root>;
}

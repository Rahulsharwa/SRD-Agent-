"use client";
/* eslint-disable @next/next/no-html-link-for-pages -- the template is a file download from an API route, not a page */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RiAlertLine, RiCheckLine, RiDownloadLine, RiDraggable, RiUploadCloud2Line } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import * as Input from "@/components/alignui/input";
import * as Modal from "@/components/alignui/modal";
import * as SegmentedControl from "@/components/alignui/segmented-control";
import * as Select from "@/components/alignui/select";
import type { ImportRunView, UploadResult } from "@/lib/imports/runs.server";
import type { LeadListView } from "@/lib/leads/lists.server";
import {
  IMPORT_TARGET_KEYS, isFinished, mappingProblem, RUN_STATUS_LABEL, TARGETS, targetFields,
  type ImportMapping, type ImportTargetKey,
} from "@/lib/imports/mapping";
import { cn } from "@/utils/cn";

const POLL_MS = 1500;
const NEW_LIST = "__new";
const NO_LIST = "";
const COLUMN_MIME = "application/x-agentsdr-column";

type Step = { kind: "upload" } | { kind: "map"; upload: UploadResult } | { kind: "progress"; run: ImportRunView };

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const data = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status})`);
  return data;
}

const errorText = (cause: unknown, fallback: string) => cause instanceof Error ? cause.message : fallback;

/**
 * Background import (plan §3.6): upload a file, map its columns onto a target
 * by dragging (or with the select beside each field), optionally into a lead
 * list, then follow the worker's progress. Closing never stops a run.
 */
export function ImportWizard({ onClose, onImported }: { onClose: () => void; onImported: () => void }) {
  const [step, setStep] = useState<Step>({ kind: "upload" });
  const title = step.kind === "upload" ? "Import" : step.kind === "map" ? "Map columns" : "Importing";
  return (
    <Modal.Root open onOpenChange={(open) => { if (!open) onClose(); }}>
      <Modal.Content size={step.kind === "map" ? "max-w-3xl" : "max-w-lg"}>
        <Modal.Header icon={RiUploadCloud2Line}>
          <Modal.Title>{title}</Modal.Title>
          <Modal.Description>
            {step.kind === "upload" && "Add people, companies or suppressions from a spreadsheet. Large files import in the background."}
            {step.kind === "map" && (step.upload.run.filename ?? "Your file")}
            {step.kind === "progress" && "You can close this window; the import keeps running."}
          </Modal.Description>
        </Modal.Header>
        {step.kind === "upload" && <UploadStep onUploaded={(upload) => setStep({ kind: "map", upload })} onOpenRun={(run) => setStep({ kind: "progress", run })} onClose={onClose} />}
        {step.kind === "map" && <MapStep upload={step.upload} onStarted={(run) => setStep({ kind: "progress", run })} onBack={() => setStep({ kind: "upload" })} />}
        {step.kind === "progress" && <ProgressStep initial={step.run} onFinished={onImported} onClose={onClose} onAnother={() => setStep({ kind: "upload" })} />}
      </Modal.Content>
    </Modal.Root>
  );
}

function UploadStep({ onUploaded, onOpenRun, onClose }: { onUploaded: (upload: UploadResult) => void; onOpenRun: (run: ImportRunView) => void; onClose: () => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [recent, setRecent] = useState<ImportRunView[] | null>(null);

  useEffect(() => {
    let live = true;
    api<{ runs: ImportRunView[] }>("/api/imports?limit=5").then((data) => { if (live) setRecent(data.runs); }).catch(() => { if (live) setRecent([]); });
    return () => { live = false; };
  }, []);

  async function upload(file: File | undefined) {
    if (!file || busy) return;
    if (!/\.(csv|xlsx|xls)$/i.test(file.name)) return setError("Choose a .csv, .xlsx or .xls file");
    setBusy(true); setError("");
    try {
      const form = new FormData(); form.append("file", file);
      onUploaded(await api<UploadResult>("/api/imports", { method: "POST", body: form }));
    } catch (cause) {
      setError(errorText(cause, "Upload failed"));
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  return (
    <>
      <Modal.Body>
        <label
          onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => { event.preventDefault(); setDragging(false); void upload(event.dataTransfer.files[0]); }}
          className={cn(
            "flex cursor-pointer flex-col items-center gap-1 rounded-xl border border-dashed px-4 py-8 text-center transition focus-within:ring-2 focus-within:ring-primary-base",
            dragging ? "border-primary-base bg-primary-alpha-10" : "border-stroke-soft-200 hover:border-primary-base hover:bg-bg-weak-50",
          )}
        >
          <input ref={inputRef} type="file" accept=".xlsx,.xls,.csv" className="sr-only" disabled={busy} onChange={(event) => void upload(event.target.files?.[0])} />
          <RiUploadCloud2Line className="size-6 text-text-soft-400" aria-hidden="true" />
          <span className="text-label-sm text-text-strong-950">{busy ? "Reading file…" : "Drop a file here, or choose one"}</span>
          <span className="text-paragraph-xs text-text-soft-400">.csv, .xlsx or .xls · up to 50,000 rows</span>
        </label>
        <a href="/api/leads/people/import/template" className="mt-3 inline-flex items-center gap-1.5 text-label-sm text-primary-base hover:underline"><RiDownloadLine className="size-4" aria-hidden="true" />Download the people template</a>
        {error && <p role="alert" className="mt-3 text-paragraph-sm text-error-base">{error}</p>}
        {recent && recent.length > 0 && (
          <div className="mt-5">
            <p className="text-label-xs text-text-soft-400">Recent imports</p>
            <ul className="mt-1.5 divide-y divide-stroke-soft-200 rounded-xl border border-stroke-soft-200">
              {recent.map((run) => (
                <li key={run.id}>
                  <button type="button" onClick={() => onOpenRun(run)} disabled={run.status === "uploaded"} className="flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-bg-weak-50 disabled:cursor-default disabled:hover:bg-transparent">
                    <span className="min-w-0 flex-1 truncate text-paragraph-sm text-text-strong-950">{run.filename ?? "Untitled file"}</span>
                    <span className="shrink-0 text-paragraph-xs tabular-nums text-text-soft-400">{run.processed.toLocaleString("en-US")}/{run.totalRows.toLocaleString("en-US")}</span>
                    <StatusText status={run.status} />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Modal.Body>
      <Modal.Footer>
        <Button.Root variant="neutral" mode="stroke" size="small" onClick={onClose}>Cancel</Button.Root>
      </Modal.Footer>
    </>
  );
}

function StatusText({ status }: { status: ImportRunView["status"] }) {
  const tone = status === "completed" ? "text-success-base" : status === "failed" ? "text-error-base" : status === "completed_with_issues" ? "text-warning-base" : "text-text-sub-600";
  return <span className={cn("shrink-0 text-label-xs", tone)}>{RUN_STATUS_LABEL[status]}</span>;
}

function MapStep({ upload, onStarted, onBack }: { upload: UploadResult; onStarted: (run: ImportRunView) => void; onBack: () => void }) {
  const { run, preview, suggestions, customFields, duplicateOf } = upload;
  const headers = run.headers;
  const [target, setTarget] = useState<ImportTargetKey>("leads");
  const [mappings, setMappings] = useState<Record<ImportTargetKey, ImportMapping>>(suggestions);
  const [lists, setLists] = useState<LeadListView[] | null>(null);
  const [listChoice, setListChoice] = useState<string>(NO_LIST);
  const [newListName, setNewListName] = useState(() => (run.filename ?? "").replace(/\.(csv|xlsx|xls)$/i, "").slice(0, 200));
  const [overField, setOverField] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    api<{ lists: LeadListView[] }>("/api/leads/lists").then((data) => { if (live) setLists(data.lists); }).catch(() => { if (live) setLists([]); });
    return () => { live = false; };
  }, []);

  const mapping = mappings[target];
  const fields = useMemo(() => targetFields(target, customFields[target]), [target, customFields]);
  const usedBy = useMemo(() => new Map(Object.entries(mapping).map(([key, index]) => [index, key])), [mapping]);
  const problem = mappingProblem(mapping, target, headers.length, customFields[target]);
  const listProblem = target === "leads" && listChoice === NEW_LIST && !newListName.trim() ? "Name the new list" : null;

  const assign = useCallback((field: string, column: number | null) => {
    setMappings((current) => {
      const next: ImportMapping = {};
      for (const [key, index] of Object.entries(current[target])) if (key !== field && index !== column) next[key] = index;
      if (column !== null) next[field] = column;
      return { ...current, [target]: next };
    });
  }, [target]);

  const sample = (index: number) => preview.map((row) => String(row[index] ?? "").trim()).find(Boolean) ?? "";

  async function start() {
    setBusy(true); setError("");
    try {
      const list = target !== "leads" || listChoice === NO_LIST ? null : listChoice === NEW_LIST ? { name: newListName.trim() } : { id: listChoice };
      onStarted(await api<ImportRunView>(`/api/imports/${run.id}/start`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target, mapping, list }),
      }));
    } catch (cause) {
      setError(errorText(cause, "Could not start the import"));
      setBusy(false);
    }
  }

  return (
    <>
      <Modal.Body className="space-y-4">
        {duplicateOf && (
          <p role="status" className="flex items-start gap-2 rounded-xl bg-warning-lighter px-3 py-2 text-paragraph-sm text-warning-dark">
            <RiAlertLine className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>This exact file was already imported on {new Date(duplicateOf.createdAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })} ({RUN_STATUS_LABEL[duplicateOf.status].toLowerCase()}). Importing it again adds nothing new for rows that already exist.</span>
          </p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-label-sm text-text-strong-950">Import into</span>
          <SegmentedControl.Root value={target} onValueChange={(value) => setTarget(value as ImportTargetKey)}>
            <SegmentedControl.List className="w-auto auto-cols-auto">
              {IMPORT_TARGET_KEYS.map((key) => <SegmentedControl.Trigger key={key} value={key} className="px-3">{TARGETS[key].label}</SegmentedControl.Trigger>)}
            </SegmentedControl.List>
          </SegmentedControl.Root>
        </div>

        <div className="grid gap-4 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <section aria-labelledby="import-columns">
            <h3 id="import-columns" className="text-label-xs text-text-soft-400">File columns · {run.totalRows.toLocaleString("en-US")} rows</h3>
            <p className="mt-0.5 text-paragraph-xs text-text-soft-400">Drag a column onto a field.</p>
            <ul className="mt-2 max-h-80 space-y-1.5 overflow-y-auto pr-1">
              {headers.map((header, index) => {
                const field = usedBy.get(index);
                return (
                  <li
                    key={index}
                    draggable
                    onDragStart={(event) => { event.dataTransfer.setData(COLUMN_MIME, String(index)); event.dataTransfer.effectAllowed = "link"; }}
                    className={cn("flex cursor-grab items-center gap-2 rounded-lg border px-2 py-1.5 active:cursor-grabbing", field ? "border-primary-alpha-24 bg-primary-alpha-10" : "border-stroke-soft-200 bg-bg-white-0")}
                  >
                    <RiDraggable className="size-4 shrink-0 text-text-soft-400" aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-label-sm text-text-strong-950">{header || `Column ${index + 1}`}</span>
                      <span className="block truncate text-paragraph-xs text-text-soft-400">{sample(index) || "—"}</span>
                    </span>
                    {field && <RiCheckLine className="size-4 shrink-0 text-primary-base" aria-label={`Mapped to ${fields.find((f) => f.key === field)?.label ?? field}`} />}
                  </li>
                );
              })}
            </ul>
          </section>

          <section aria-labelledby="import-fields">
            <h3 id="import-fields" className="text-label-xs text-text-soft-400">{TARGETS[target].label} fields</h3>
            <ul className="mt-2 max-h-[22.5rem] space-y-1.5 overflow-y-auto pr-1">
              {fields.map((field) => {
                const column = mapping[field.key];
                const required = field.required || TARGETS[target].needsOneOf?.includes(field.key);
                return (
                  <li
                    key={field.key}
                    onDragOver={(event) => { if (event.dataTransfer.types.includes(COLUMN_MIME)) { event.preventDefault(); setOverField(field.key); } }}
                    onDragLeave={() => setOverField((current) => current === field.key ? null : current)}
                    onDrop={(event) => {
                      event.preventDefault(); setOverField(null);
                      const index = Number(event.dataTransfer.getData(COLUMN_MIME));
                      if (Number.isInteger(index) && index >= 0 && index < headers.length) assign(field.key, index);
                    }}
                    className={cn("flex items-center gap-3 rounded-lg border px-2.5 py-1.5 transition", overField === field.key ? "border-primary-base bg-primary-alpha-10" : "border-stroke-soft-200")}
                  >
                    <span className="w-32 shrink-0 text-label-sm text-text-strong-950">
                      {field.label}{required && <span className="text-text-soft-400" title={field.hint ?? "Required"}> *</span>}
                    </span>
                    <div className="min-w-0 flex-1">
                      <Select.Root size="small" value={column === undefined ? "" : String(column)} onValueChange={(value) => assign(field.key, value === "" ? null : Number(value))}>
                        <Select.Trigger aria-label={`Column for ${field.label}`}><Select.Value placeholder="Not imported" /></Select.Trigger>
                        <Select.Content>
                          <Select.Item value="">Not imported</Select.Item>
                          {headers.map((header, index) => <Select.Item key={index} value={String(index)}>{header || `Column ${index + 1}`}</Select.Item>)}
                        </Select.Content>
                      </Select.Root>
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        </div>

        {target === "leads" && (
          <div className="flex flex-wrap items-center gap-2 border-t border-stroke-soft-200 pt-4">
            <span className="text-label-sm text-text-strong-950">Add to list</span>
            <div className="w-56">
              <Select.Root size="small" value={listChoice} onValueChange={setListChoice}>
                <Select.Trigger aria-label="Add to list"><Select.Value /></Select.Trigger>
                <Select.Content>
                  <Select.Item value={NO_LIST}>No list</Select.Item>
                  <Select.Item value={NEW_LIST}>New list…</Select.Item>
                  {(lists ?? []).map((list) => <Select.Item key={list.id} value={list.id}>{list.name} ({list.members.toLocaleString("en-US")})</Select.Item>)}
                </Select.Content>
              </Select.Root>
            </div>
            {listChoice === NEW_LIST && (
              <Input.Root size="small" className="w-56">
                <Input.Wrapper><Input.Input aria-label="New list name" placeholder="List name" maxLength={200} value={newListName} onChange={(event) => setNewListName(event.target.value)} /></Input.Wrapper>
              </Input.Root>
            )}
          </div>
        )}
        {(error || problem || listProblem) && <p role={error ? "alert" : "status"} className={cn("text-paragraph-sm", error ? "text-error-base" : "text-text-sub-600")}>{error || problem || listProblem}</p>}
      </Modal.Body>
      <Modal.Footer>
        <Button.Root variant="neutral" mode="stroke" size="small" disabled={busy} onClick={onBack}>Back</Button.Root>
        <Button.Root variant="primary" mode="filled" size="small" disabled={busy || !!problem || !!listProblem} onClick={() => void start()}>
          {busy ? "Starting…" : `Import ${run.totalRows.toLocaleString("en-US")} ${run.totalRows === 1 ? "row" : "rows"}`}
        </Button.Root>
      </Modal.Footer>
    </>
  );
}

function ProgressStep({ initial, onFinished, onClose, onAnother }: { initial: ImportRunView; onFinished: () => void; onClose: () => void; onAnother: () => void }) {
  const [run, setRun] = useState(initial);
  const [error, setError] = useState("");
  const [cancelling, setCancelling] = useState(false);
  const finished = isFinished(run.status);
  const notified = useRef(false);

  useEffect(() => {
    if (finished) {
      if (!notified.current) { notified.current = true; onFinished(); }
      return;
    }
    const timer = setTimeout(() => {
      api<ImportRunView>(`/api/imports/${run.id}`).then((next) => { setRun(next); setError(""); }).catch((cause) => setError(errorText(cause, "Could not read progress")));
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [run, finished, onFinished]);

  async function cancel() {
    setCancelling(true);
    try { setRun(await api<ImportRunView>(`/api/imports/${run.id}/cancel`, { method: "POST" })); }
    catch (cause) { setError(errorText(cause, "Could not cancel")); }
    finally { setCancelling(false); }
  }

  const percent = run.totalRows ? Math.round((run.processed / run.totalRows) * 100) : finished ? 100 : 0;
  const counts: Array<[string, number]> = [
    ["Added", run.inserted], ["Already there", run.duplicates], ["Skipped", run.invalid],
    ...(run.targetKey === "leads" ? [["To review", run.review] as [string, number]] : []),
  ];
  const skipped = run.report?.skipped ?? [];

  return (
    <>
      <Modal.Body className="space-y-4">
        <div>
          <div className="flex items-baseline justify-between gap-2">
            <span className="truncate text-label-sm text-text-strong-950">{run.filename ?? "Import"} → {TARGETS[run.targetKey].label}{run.list ? ` · ${run.list.name}` : ""}</span>
            <StatusText status={run.status} />
          </div>
          <div className="mt-2 h-2 overflow-hidden rounded-full bg-bg-soft-200" role="progressbar" aria-label="Import progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
            <div className={cn("h-full rounded-full transition-[width] duration-500", run.status === "failed" ? "bg-error-base" : "bg-primary-base")} style={{ width: `${percent}%` }} />
          </div>
          <p className="mt-1 text-paragraph-xs tabular-nums text-text-soft-400">{run.processed.toLocaleString("en-US")} of {run.totalRows.toLocaleString("en-US")} rows</p>
        </div>
        <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {counts.map(([label, value]) => (
            <div key={label} className="rounded-xl bg-bg-weak-50 px-3 py-2">
              <dt className="text-paragraph-xs text-text-sub-600">{label}</dt>
              <dd className="text-label-md tabular-nums text-text-strong-950">{value.toLocaleString("en-US")}</dd>
            </div>
          ))}
        </dl>
        {run.review > 0 && <p className="text-paragraph-sm text-text-sub-600">{run.review.toLocaleString("en-US")} new {run.review === 1 ? "person looks" : "people look"} like someone you already have. They wait in duplicate review.</p>}
        {run.error && <p role="alert" className="text-paragraph-sm text-error-base">{run.error}</p>}
        {skipped.length > 0 && (
          <div>
            <p className="text-label-xs text-text-soft-400">Skipped rows{run.report && run.report.skippedTotal > skipped.length ? ` (first ${skipped.length} of ${run.report.skippedTotal.toLocaleString("en-US")})` : ""}</p>
            <ul className="mt-1.5 max-h-36 space-y-0.5 overflow-auto rounded-xl bg-bg-weak-50 p-2 text-paragraph-xs text-text-sub-600">
              {skipped.map((item, index) => <li key={`${item.row}:${index}`}><span className="tabular-nums">Row {item.row}</span>: {item.reason}</li>)}
            </ul>
          </div>
        )}
        {error && <p role="alert" className="text-paragraph-sm text-error-base">{error}</p>}
      </Modal.Body>
      <Modal.Footer>
        {finished
          ? <Button.Root variant="neutral" mode="stroke" size="small" onClick={onAnother}>Import another file</Button.Root>
          : <Button.Root variant="error" mode="stroke" size="small" disabled={cancelling} onClick={() => void cancel()}>{cancelling ? "Stopping…" : "Stop import"}</Button.Root>}
        <Button.Root variant="primary" mode="filled" size="small" onClick={onClose}>{finished ? "Done" : "Close"}</Button.Root>
      </Modal.Footer>
    </>
  );
}

"use client";

import { useState } from "react";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";
import { contactFields, type ContactField, type Lead } from "@/lib/imported-leads/config";
import type { BaserowTable } from "@/lib/v2/providers";
import { crmApi, crmRequest } from "./client";

type Issue = { number: number; identity: string; issues: string[] };
type Mapping = Partial<Record<ContactField, number>>;
type Columns = { headers: string[]; suggested: Mapping; sheets: string[]; total: number };
type Preview = { digest: string; ready: number; total: number; records: (Issue & { values: Lead["fields"] })[] };
type Summary = { imported: number; total: number; report: Issue[] };

function downloadReport(report: Issue[]) {
  const cell = (value: string) => '"' + (/^[\s]*[=+@-]|^[\t\r\n]/.test(value) ? "'" : "") + value.replaceAll('"', '""') + '"';
  const csv = ["Record,Contact,Issue", ...report.map(({ number, identity, issues }) =>
    [String(number), identity, issues.join(" ")].map(cell).join(","))].join("\r\n");
  const objectUrl = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = "lead-import-report.csv";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

export function LeadImport({ onImported }: { onImported: () => void }) {
  const [mode, setMode] = useState<"file" | "baserow">("file");
  const [file, setFile] = useState<File>();
  const [sheet, setSheet] = useState("");
  const [table, setTable] = useState("");
  const [tables, setTables] = useState<BaserowTable[]>([]);
  const [columns, setColumns] = useState<Columns>();
  const [mapping, setMapping] = useState<Mapping>({});
  const [preview, setPreview] = useState<Preview>();
  const [summary, setSummary] = useState<Summary>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const url = `${crmApi}/import`;

  function reset() {
    setColumns(undefined);
    setMapping({});
    setPreview(undefined);
    setSummary(undefined);
    setError("");
  }

  async function act(action: "columns" | "preview" | "import" | "tables", selectedSheet = sheet) {
    setPending(true);
    setError("");
    const form = new FormData();
    form.set("source", mode);
    form.set("action", action);
    if (file && mode === "file") {
      form.set("file", file);
      if (selectedSheet) form.set("sheet", selectedSheet);
    }
    if (preview) form.set("digest", preview.digest);
    if (mode === "baserow") form.set("table", table);
    form.set("mapping", JSON.stringify(mapping));
    form.set("headers", JSON.stringify(columns?.headers ?? []));
    const request = { method: "POST", body: form };
    try {
      if (action === "tables") {
        const result = await crmRequest<BaserowTable[]>(url);
        setTables(result);
        if (!result.length) setError("The saved token has no other accessible tables.");
      } else if (action === "columns") {
        const result = await crmRequest<Columns>(url, request);
        setColumns(result);
        setSheet(selectedSheet || result.sheets[0] || "");
        setMapping(result.suggested);
        setPreview(undefined);
        setSummary(undefined);
      } else if (action === "preview") {
        setPreview(await crmRequest<Preview>(url, request));
        setSummary(undefined);
      } else {
        const result = await crmRequest<Summary>(url, request);
        setSummary(result);
        setPreview(undefined);
        if (result.imported) onImported();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Import failed.");
    } finally {
      setPending(false);
    }
  }

  return <fieldset disabled={pending} className="space-y-4 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-4 sm:p-5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-label-md">Import leads</h2>
      <a className={buttonClass} href={`${url}?template=1`} download>CRM table template</a>
    </div>
    <div className="flex flex-wrap items-end gap-3">
      <label className="space-y-1 text-label-sm">Source
        <select className={inputClass} value={mode} onChange={(event) => { setMode(event.target.value === "baserow" ? "baserow" : "file"); setSheet(""); reset(); }}>
          <option value="file">CSV or Excel</option><option value="baserow">Baserow table</option>
        </select>
      </label>
      {mode === "file" ? <label className="space-y-1 text-label-sm">Upload file
        <input className={inputClass} type="file" accept=".csv,.xls,.xlsx" onChange={(event) => { setFile(event.target.files?.[0]); setSheet(""); reset(); }} />
      </label> : <>
        <label className="space-y-1 text-label-sm">Baserow source table
          <select className={inputClass} value={table} onChange={(event) => { setTable(event.target.value); reset(); }}>
            <option value="">Choose a table</option>
            {tables.map(({ id, name }) => <option key={id} value={id}>{name} · {id}</option>)}
          </select>
        </label>
        <button className={buttonClass} type="button" onClick={() => void act("tables")}>Load tables</button>
      </>}
      <button className={buttonClass} type="button" disabled={mode === "file" ? !file : !table} onClick={() => void act("columns")}>Load columns</button>
    </div>
    {columns && <>
      {columns.sheets.length > 1 && <label className="block max-w-xs space-y-1 text-label-sm">Excel sheet
        <select className={inputClass} value={sheet} onChange={(event) => void act("columns", event.target.value)}>
          {columns.sheets.map((item) => <option key={item}>{item}</option>)}
        </select>
      </label>}
      <p className="text-paragraph-sm text-text-sub-600">{columns.total} source records. Match the columns needed to identify each contact.</p>
      <div className="grid gap-3 sm:grid-cols-3">
        {contactFields.map((field) => <label className="space-y-1 text-label-sm" key={field}>{field}
          <select className={inputClass} value={mapping[field] ?? ""} onChange={(event) => {
            const next = { ...mapping };
            if (event.target.value === "") delete next[field];
            else next[field] = Number(event.target.value);
            setMapping(next);
            setPreview(undefined);
            setSummary(undefined);
          }}>
            <option value="">Skip column</option>
            {columns.headers.map((header, index) => <option value={index} key={index}>{header || `Column ${index + 1}`}</option>)}
          </select>
        </label>)}
      </div>
      <button className={buttonClass} type="button" onClick={() => void act("preview")}>Preview import</button>
    </>}
    <div aria-live="polite" className="space-y-3 text-paragraph-sm">
      {pending && <p role="status">Working…</p>}
      {error && <p role="alert" className="text-error-base">{error}</p>}
      {preview && <>
        <p>{preview.ready} of {preview.total} records ready. {preview.total - preview.ready} skipped.</p>
        <div className="max-h-72 overflow-auto rounded-lg border border-stroke-soft-200">
          <table className="w-full text-left text-paragraph-sm">
            <thead className="sticky top-0 bg-bg-weak-50"><tr>
              {["Record", "Name", "Company", "Email or LinkedIn", "Result"].map((heading) => <th className="px-3 py-2" key={heading}>{heading}</th>)}
            </tr></thead>
            <tbody>{preview.records.map(({ number, values, issues }) => <tr key={number} className="border-t border-stroke-soft-200 align-top">
              {[number, values.Name, values.Company, values.Email || values["LinkedIn URL"], issues.join(" ") || "Ready"].map((value, index) =>
                <td className="px-3 py-2" key={index}>{value || "—"}</td>)}
            </tr>)}</tbody>
          </table>
        </div>
        <div className="flex flex-wrap gap-2">
          <button className={primaryClass} type="button" disabled={!preview.ready} onClick={() => void act("import")}>Import {preview.ready} records</button>
          {preview.ready < preview.total && <button className={buttonClass} type="button" onClick={() => downloadReport(preview.records.filter(({ issues }) => issues.length))}>Download issues</button>}
        </div>
      </>}
      {summary && <div className="space-y-2">
        <p>{summary.imported} of {summary.total} records confirmed in Baserow. {summary.report.length} skipped or failed.</p>
        {!!summary.report.length && <button type="button" className={buttonClass} onClick={() => downloadReport(summary.report)}>Download skipped and failed records</button>}
      </div>}
    </div>
  </fieldset>;
}

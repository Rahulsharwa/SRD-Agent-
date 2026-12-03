"use client";

import Link from "next/link";
import { Field } from "@/components/settings/SettingsKit";
import type { ProviderStatus } from "@/lib/v2/providers";
import { buttonClass, inputClass } from "./controls";
import { ProviderCard } from "./ProviderCard";

export function BaserowConfiguration({ status }: { status: ProviderStatus }) {
  return (
    <div className="max-w-3xl space-y-3">
      <div className="flex flex-wrap gap-2">
        <Link href="/imported-leads" className={buttonClass}>Imported Leads CRM</Link>
        <a href="/api/imported-leads/import?template=1" className={buttonClass} download>Download CRM table template</a>
      </div>
      <ProviderCard initial={status}>
        {({ values, setValues, tables, loadTables, busy, configured }) => {
          const databaseIds = [...new Set(tables.map((table) => String(table.databaseId)))];
          if (values.databaseId && !databaseIds.includes(values.databaseId)) databaseIds.push(values.databaseId);
          const visibleTables = tables.filter((table) => String(table.databaseId) === values.databaseId);
          const savedTableMissing = values.tableId && !visibleTables.some((table) => String(table.id) === values.tableId);
          return (
            <fieldset className="grid gap-4 sm:grid-cols-2" disabled={busy}>
              <Field label="Baserow instance URL" htmlFor="baserow-url" required>
                <input id="baserow-url" className={inputClass} type="url" required value={values.origin} onChange={(event) => setValues({ origin: event.target.value, databaseId: "", tableId: "" })} />
              </Field>
              <Field label="Workspace label" htmlFor="baserow-workspace" optional description="A local label for the workspace selected when you created the token.">
                <input id="baserow-workspace" className={inputClass} maxLength={128} value={values.workspace} onChange={(event) => setValues({ workspace: event.target.value })} placeholder="Token workspace" />
              </Field>
              <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
                <button type="button" className={buttonClass} disabled={!configured} onClick={() => void loadTables()}>Load tables from saved token</button>
                <p className="text-paragraph-xs text-text-sub-600">Save a new token or instance URL before loading tables.</p>
              </div>
              <Field label="Database" htmlFor="baserow-database">
                <select id="baserow-database" className={inputClass} value={values.databaseId} onChange={(event) => setValues({ databaseId: event.target.value, tableId: "" })}>
                  <option value="">Select a database</option>
                  {databaseIds.map((id) => <option key={id} value={id}>Database {id}</option>)}
                </select>
              </Field>
              <Field label="Table" htmlFor="baserow-table">
                <select id="baserow-table" className={inputClass} value={values.tableId} onChange={(event) => setValues({ tableId: event.target.value })}>
                  <option value="">Select a table</option>
                  {savedTableMissing && <option value={values.tableId}>Table {values.tableId}</option>}
                  {visibleTables.map(({ id, name }) => <option key={id} value={id}>{name} · {id}</option>)}
                </select>
              </Field>
            </fieldset>
          );
        }}
      </ProviderCard>
    </div>
  );
}

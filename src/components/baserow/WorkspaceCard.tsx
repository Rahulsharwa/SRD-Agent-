"use client";

import { useState } from "react";
import * as Button from "@/components/alignui/button";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { useDialogs } from "@/components/DialogProvider";
import { Callout, Field } from "@/components/settings/SettingsKit";
import { NativeSelect, TextInput, when } from "@/components/social/kit";
import type { PublicConnection } from "@/lib/baserow/connections";
import type { FixPlan, StructureResult, TableResult } from "@/lib/baserow/structure";
import type { DiscoveredWorkspace, WorkspaceView } from "@/lib/baserow/structure.server";
import type { ConversionPreview } from "@/lib/baserow/conversion.server";
import { cn } from "@/utils/cn";
import { baserowApi, FIELD_STATUS, host, StructurePill, useAction } from "./kit";

const DESCRIPTION: Record<WorkspaceView["purpose"], string> = {
  access: "Admins only: a read-only mirror of connections, team access, sync health and the audit log. No secrets.",
  leads_crm: "Leads, companies, lists, imports, the CRM pipeline, notes and suppressions. Synced both ways.",
  campaigns: "Campaigns, steps, enrollments, emails, replies, meetings and daily analytics.",
  social: "n8n's content table. Checked with Social Media's own field mapping; changed only in Baserow.",
};

/** One workspace purpose: which connection and database it uses, its structure, Fix automatically, the Kuma prompt. */
export function WorkspaceCard({ view, connections, onChange }: { view: WorkspaceView; connections: PublicConnection[]; onChange: (next?: WorkspaceView) => Promise<void> }) {
  const dialogs = useDialogs();
  const { busy, error, notice, run } = useAction();
  const result = view.result;
  const status = view.workspace ? view.workspace.status : "unchecked";
  const actions = view.plan?.actions.length ?? 0;

  async function fix(plan: FixPlan) {
    const summary = describePlan(plan);
    const ok = await dialogs.confirm({
      title: `Fix ${view.blueprint.workspaceName}?`,
      description: (
        <div className="flex flex-col gap-2">
          <p>AgentSDR will make {plan.actions.length} change{plan.actions.length === 1 ? "" : "s"} in Baserow: {summary}.</p>
          <p>Nothing is deleted or renamed, and fields you added yourself are left alone.</p>
          {plan.skipped.length > 0 && <p>{plan.skipped.length} difference{plan.skipped.length === 1 ? "" : "s"} on tables that hold rows will be left for you to change by hand.</p>}
        </div>
      ),
      confirmLabel: "Fix automatically",
    });
    if (!ok) return;
    void run("fix", () => baserowApi<WorkspaceView>(`structure/${view.purpose}/fix`, { method: "POST" }), (next) => {
      void onChange(next);
      const failed = next.lastFix?.steps.filter((s) => !s.ok).length ?? 0;
      return failed ? undefined : `Fixed. ${next.lastFix?.steps.length ?? 0} change(s) made and checked again.`;
    });
  }

  /** Guided conversion: preview what each value becomes, confirm, then run it. */
  async function convert(table: string, field: string) {
    const key = `convert:${table}:${field}`;
    let preview: ConversionPreview | null = null;
    await run(key, async () => { preview = await baserowApi<ConversionPreview>(`structure/${view.purpose}/convert`, { method: "POST", body: { table, field } }); });
    const p = preview as ConversionPreview | null;
    if (!p) return;
    const { summary } = p;
    const ok = await dialogs.confirm({
      title: `Convert ${p.table} → ${p.field} to ${p.toType}?`,
      description: (
        <div className="flex flex-col gap-2">
          <p>{summary.total} row(s): {summary.converted} convert, {summary.empty} empty, <strong>{summary.lost} cannot convert</strong>.</p>
          {summary.examples.length > 0 && <p>For example: {summary.examples.map((e) => `“${e.from}” → “${e.to}”`).join(", ")}.</p>}
          {summary.losses.length > 0 && (
            <ul className="max-h-40 list-disc overflow-auto pl-4">
              {summary.losses.slice(0, 20).map((l) => <li key={l.rowId}>Row {l.rowId}: “{l.value}”, {l.reason}</li>)}
            </ul>
          )}
          <p>Every value is kept in AgentSDR first; those that cannot convert are left empty in Baserow and listed afterwards. {p.afterwards}</p>
        </div>
      ),
      confirmLabel: summary.lost ? `Convert, leaving ${summary.lost} empty` : "Convert",
    });
    if (!ok) return;
    void run(key, () => baserowApi<{ status: string; written: number; verified: boolean; mismatched: unknown[] }>(`structure/${view.purpose}/convert`, { method: "POST", body: { table, field, token: p.token } }), (done) => {
      void onChange();
      return done.verified ? `Converted. ${done.written} value(s) written and checked.` : undefined;
    });
  }

  async function setRowLimit() {
    const value = await dialogs.prompt({
      title: "Baserow row limit",
      description: "Your Baserow plan's row limit for this workspace. Once it is reached, new rows wait and existing rows keep updating. Leave empty if you don't know it.",
      label: "Rows",
      defaultValue: view.workspace?.rowLimit ? String(view.workspace.rowLimit) : "",
      placeholder: "e.g. 3000",
      confirmLabel: "Save",
      allowEmpty: true,
    });
    if (value === null) return;
    const trimmed = value.replace(/[,\s]/g, "");
    const rowLimit = trimmed ? Number(trimmed) : null;
    void run("limit", () => baserowApi<{ requeued: number }>("sync/workspaces", { method: "PATCH", body: { purpose: view.purpose, rowLimit } }), (saved) => {
      void onChange();
      return saved.requeued ? `Saved. ${saved.requeued} waiting new row(s) queued again.` : "Saved.";
    });
  }

  return (
    <Frame>
      <FrameHeader
        title={view.blueprint.workspaceName}
        description={DESCRIPTION[view.purpose]}
        actions={<StructurePill status={status} />}
      />
      <FramePanel className="flex flex-col gap-4">
        {error && <Callout tone="error">{error}</Callout>}
        {notice && <Callout tone="success">{notice}</Callout>}

        <Assignment view={view} connections={connections} onSaved={() => onChange()} />

        {view.workspace && (
          <div className="flex flex-wrap items-center gap-2">
            <Button.Root size="small" variant="neutral" mode="stroke" disabled={busy !== null}
              onClick={() => void run("check", () => baserowApi<WorkspaceView>(`structure/${view.purpose}/check`, { method: "POST" }), (next) => {
                void onChange(next);
                return next.result?.status === "ok" ? "Structure matches the blueprint." : undefined;
              })}>
              {busy === "check" ? "Checking…" : "Check structure"}
            </Button.Root>
            {view.blueprint.fixable && (
              <Button.Root size="small" disabled={busy !== null || !view.plan || (actions === 0 && !view.upgrade) || Boolean(view.fixBlocked)}
                onClick={() => view.plan && void fix(view.plan)}>
                {busy === "fix" ? (view.upgrade ? "Upgrading…" : "Fixing…") : view.upgrade ? `Upgrade to v${view.upgrade.to}` : actions ? `Fix automatically (${actions})` : "Fix automatically"}
              </Button.Root>
            )}
            <span className="text-paragraph-xs text-text-sub-600">
              {view.workspace.checkedAt ? `Checked ${when(view.workspace.checkedAt)}` : "Not checked yet"}
              {rowsLabel(view.workspace.rowsUsed, view.workspace.rowLimit)}
            </span>
            {(view.purpose === "leads_crm" || view.purpose === "campaigns") && (
              <Button.Root size="small" variant="neutral" mode="ghost" disabled={busy !== null} onClick={() => void setRowLimit()}>
                {busy === "limit" ? "Saving…" : view.workspace.rowLimit ? "Change row limit" : "Set row limit"}
              </Button.Root>
            )}
          </div>
        )}
        {view.workspace && view.blueprint.fixable && view.fixBlocked && (actions > 0 || view.upgrade) && <Callout tone="info">{view.fixBlocked}</Callout>}
        {view.upgrade && (
          <Callout tone="info" title={`Blueprint v${view.upgrade.to} is available (this workspace is on v${view.upgrade.from})`}>
            {view.upgrade.notes.length > 0 && <ul className="list-disc pl-4">{view.upgrade.notes.map((note) => <li key={note}>{note}</li>)}</ul>}
            <p className="mt-1">Upgrading only adds; it is checked again afterwards and recorded.</p>
          </Callout>
        )}

        {result && <ResultView result={result} />}
        {view.plan && view.plan.skipped.length > 0 && (
          <Callout tone="warning" title="Left for a person">
            <ul className="list-disc pl-4">
              {view.plan.skipped.map((s) => (
                <li key={`${s.table}-${s.field}`}>
                  {s.table} → {s.name}: {s.reason}
                  {s.convert && s.field && !view.fixBlocked && (
                    <Button.Root size="xxsmall" variant="neutral" mode="stroke" className="ml-2 align-middle" disabled={busy !== null}
                      onClick={() => void convert(s.convert!.table, s.field!)}>
                      {busy === `convert:${s.convert.table}:${s.field}` ? "Converting…" : "Convert…"}
                    </Button.Root>
                  )}
                </li>
              ))}
            </ul>
          </Callout>
        )}
        {view.lastFix && <LastFix run={view.lastFix} />}

        <details className="group rounded-xl ring-1 ring-inset ring-stroke-soft-200">
          <summary className="cursor-pointer select-none px-4 py-3 text-label-sm text-text-strong-950">
            Kuma prompt{view.prompts.length > 1 ? "s" : ""} <span className="text-paragraph-xs text-text-sub-600">— paste into Baserow&apos;s AI assistant inside this workspace</span>
          </summary>
          <div className="flex flex-col gap-3 px-4 pb-4">
            {view.prompts.map((p) => <Prompt key={p.title} title={p.title} text={p.text} />)}
          </div>
        </details>
      </FramePanel>
    </Frame>
  );
}

/** "· 1,240 of 3,000 rows (41%)", or the count alone when the limit is unknown. */
function rowsLabel(used: number | null, limit: number | null): string {
  if (used === null && !limit) return "";
  const count = (used ?? 0).toLocaleString("en-US");
  if (!limit) return ` · ${count} rows`;
  return ` · ${count} of ${limit.toLocaleString("en-US")} rows (${Math.min(100, Math.round(((used ?? 0) / limit) * 100))}%)`;
}

function describePlan(plan: FixPlan): string {
  const count = (kind: FixPlan["actions"][number]["kind"]) => plan.actions.filter((a) => a.kind === kind).length;
  return [
    count("create_database") && "create the database",
    count("create_table") && `create ${count("create_table")} table(s)`,
    count("create_field") && `add ${count("create_field")} field(s)`,
    count("add_options") && `add options to ${count("add_options")} field(s)`,
    count("change_type") && `change the type of ${count("change_type")} field(s)`,
  ].filter(Boolean).join(", ");
}

function Assignment({ view, connections, onSaved }: { view: WorkspaceView; connections: PublicConnection[]; onSaved: () => Promise<void> }) {
  const { busy, error, run } = useAction();
  const eligible = connections.filter((c) => c.status !== "disconnected" && (view.purpose === "social" ? c.purpose !== "provisioning" : c.purpose !== "social"));
  const initial = view.workspace?.connectionId ?? eligible.find((c) => c.isDefault)?.id ?? eligible[0]?.id ?? "";
  const [connectionId, setConnectionId] = useState(initial);
  const [found, setFound] = useState<{ workspaces: DiscoveredWorkspace[]; byToken: boolean } | null>(null);
  const [workspaceId, setWorkspaceId] = useState<number | null>(view.workspace?.baserowWorkspaceId ?? null);
  const [databaseId, setDatabaseId] = useState<string>(view.workspace?.databaseId ? String(view.workspace.databaseId) : "");
  const connection = eligible.find((c) => c.id === connectionId);
  const changed = connectionId !== view.workspace?.connectionId
    || (workspaceId ?? null) !== (view.workspace?.baserowWorkspaceId ?? null)
    || (databaseId ? Number(databaseId) : null) !== (view.workspace?.databaseId ?? null);

  if (!eligible.length) return <Callout tone="info">Add a Baserow connection above first.</Callout>;
  const databases = found ? (found.byToken ? found.workspaces[0]?.databases ?? [] : found.workspaces.find((w) => w.id === workspaceId)?.databases ?? []) : [];

  return (
    <div className="flex flex-col gap-3">
      {error && <Callout tone="error">{error}</Callout>}
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
        <Field label="Connection" htmlFor={`ws-conn-${view.purpose}`}>
          <NativeSelect id={`ws-conn-${view.purpose}`} className="w-full" value={connectionId}
            onChange={(e) => { setConnectionId(e.target.value); setFound(null); setWorkspaceId(null); setDatabaseId(""); }}>
            {eligible.map((c) => <option key={c.id} value={c.id}>{c.name} · {host(c.origin)} · {c.authMethod === "password" ? "sign-in" : "token"}</option>)}
          </NativeSelect>
        </Field>
        {view.purpose !== "social" && (
          <Button.Root size="small" variant="neutral" mode="stroke" disabled={busy !== null || !connectionId}
            onClick={() => void run("discover", () => baserowApi<{ workspaces: DiscoveredWorkspace[]; byToken: boolean }>(`connections/${connectionId}/discover`), (r) => {
              setFound(r);
              if (!r.byToken) {
                const ws = r.workspaces.find((w) => w.name?.trim().toLowerCase() === view.blueprint.workspaceName.toLowerCase());
                if (ws && !workspaceId) setWorkspaceId(ws.id);
                const database = ws?.databases.find((d) => d.name === view.blueprint.databaseName);
                if (database && !databaseId) setDatabaseId(String(database.id));
              }
            })}>
            {busy === "discover" ? "Looking…" : "Find in Baserow"}
          </Button.Root>
        )}
      </div>
      {view.purpose !== "social" && (found || view.workspace?.databaseId || connection?.authMethod === "token") && (
        <div className="grid gap-3 sm:grid-cols-2">
          {found && !found.byToken ? (
            <>
              <Field label="Baserow workspace" htmlFor={`ws-ws-${view.purpose}`}>
                <NativeSelect id={`ws-ws-${view.purpose}`} className="w-full" value={workspaceId ?? ""}
                  onChange={(e) => { setWorkspaceId(e.target.value ? Number(e.target.value) : null); setDatabaseId(""); }}>
                  <option value="">Choose…</option>
                  {found.workspaces.map((w) => <option key={w.id ?? 0} value={w.id ?? ""}>{w.name}</option>)}
                </NativeSelect>
              </Field>
              <Field label="Database" htmlFor={`ws-db-${view.purpose}`} description={`Leave empty to create "${view.blueprint.databaseName}" with Fix automatically.`}>
                <NativeSelect id={`ws-db-${view.purpose}`} className="w-full" value={databaseId} onChange={(e) => setDatabaseId(e.target.value)}>
                  <option value="">None yet</option>
                  {databases.map((d) => <option key={d.id} value={d.id}>{d.name} · {d.tables} tables</option>)}
                </NativeSelect>
              </Field>
            </>
          ) : (
            <Field label="Database id" htmlFor={`ws-dbid-${view.purpose}`} description="A database token cannot list databases by name: enter the id from the database's API docs in Baserow.">
              {found?.byToken ? (
                <NativeSelect id={`ws-dbid-${view.purpose}`} className="w-full" value={databaseId} onChange={(e) => setDatabaseId(e.target.value)}>
                  <option value="">Choose…</option>
                  {databases.map((d) => <option key={d.id} value={d.id}>Database {d.id} · {d.tables} tables</option>)}
                </NativeSelect>
              ) : (
                <TextInput id={`ws-dbid-${view.purpose}`} inputMode="numeric" value={databaseId} onChange={(e) => setDatabaseId(e.target.value.replace(/\D/g, ""))} />
              )}
            </Field>
          )}
        </div>
      )}
      {changed && (
        <div className="flex items-center gap-2">
          <Button.Root size="small" disabled={busy !== null || !connectionId}
            onClick={() => void run("assign", () => baserowApi("workspaces", {
              method: "PUT",
              body: { purpose: view.purpose, connectionId, baserowWorkspaceId: workspaceId, databaseId: databaseId ? Number(databaseId) : null },
            }), () => void onSaved())}>
            {view.workspace ? "Save" : "Use this connection"}
          </Button.Root>
          {!view.workspace && view.purpose !== "social" && connection?.authMethod === "password" && (
            <span className="text-paragraph-xs text-text-sub-600">The check finds &ldquo;{view.blueprint.workspaceName}&rdquo; by name if you skip Find in Baserow.</span>
          )}
        </div>
      )}
    </div>
  );
}

function ResultView({ result }: { result: StructureResult }) {
  const live = result.tables.some((t) => t.extras.length > 0);
  return (
    <div className="flex flex-col gap-2">
      <p className="text-paragraph-xs text-text-sub-600">
        {result.counts.ok} fields OK{result.counts.compatible ? ` · ${result.counts.compatible} work with a different type` : ""}
        {result.counts.missing ? ` · ${result.counts.missing} missing` : ""}{result.counts.wrong ? ` · ${result.counts.wrong} to change` : ""}
        {` · blueprint v${result.blueprintVersion}`}
      </p>
      <ul className="divide-y divide-stroke-soft-200 rounded-xl ring-1 ring-inset ring-stroke-soft-200">
        {result.tables.map((t) => <TableRow key={t.key} table={t} live={live} />)}
      </ul>
    </div>
  );
}

function TableRow({ table, live }: { table: TableResult; live: boolean }) {
  const differences = table.fields.filter((f) => f.status !== "ok" || f.actualName);
  const own = table.extras.filter((e) => !e.related);
  const open = table.status !== "ok" && table.status !== "missing";
  return (
    <li>
      <details open={open && differences.length <= 6}>
        <summary className="flex cursor-pointer select-none flex-wrap items-center gap-2 px-4 py-2.5">
          <span className="text-label-sm text-text-strong-950">{table.name}</span>
          {table.actualName && <span className="text-paragraph-xs text-text-sub-600">(named “{table.actualName}” in Baserow)</span>}
          {table.optional && <span className="text-paragraph-xs text-text-sub-600">optional</span>}
          <span className="ml-auto flex items-center gap-2">
            {table.rowCount !== null && <span className="text-paragraph-xs tabular-nums text-text-sub-600">{table.rowCount.toLocaleString("en-US")} rows</span>}
            {table.optional && table.status === "missing" ? <span className="text-paragraph-xs text-text-sub-600">Not used</span> : <StatusDot status={table.status} />}
          </span>
        </summary>
        {(differences.length > 0 || table.problems?.length || own.length > 0) && (
          <div className="flex flex-col gap-1 px-4 pb-3 text-paragraph-xs">
            {table.problems?.map((p) => <p key={p} className="text-text-sub-600">{p}</p>)}
            {table.status !== "missing" && differences.map((f) => (
              <p key={f.key} className="flex flex-wrap gap-x-2">
                <span className={cn("text-label-xs", f.status === "ok" || f.status === "compatible" ? "text-text-sub-600" : f.required ? "text-error-base" : "text-warning-base")}>{FIELD_STATUS[f.status]}</span>
                <span className="text-text-strong-950">{f.name}</span>
                {f.actualName && <span className="text-text-sub-600">named “{f.actualName}” in Baserow</span>}
                {f.detail && <span className="text-text-sub-600">— {f.detail}</span>}
              </p>
            ))}
            {live && own.length > 0 && <p className="text-text-sub-600">Your own fields, left alone: {own.map((e) => e.name).join(", ")}</p>}
          </div>
        )}
      </details>
    </li>
  );
}

function StatusDot({ status }: { status: TableResult["status"] }) {
  return <StructurePill status={status} />;
}

function LastFix({ run }: { run: NonNullable<WorkspaceView["lastFix"]> }) {
  const failed = run.steps.filter((s) => !s.ok);
  const tone = run.status === "applied" ? "success" : run.status === "running" ? "info" : run.status === "partial" ? "warning" : "error";
  const label = { applied: "Last fix applied", running: "Fix running", partial: "Last fix partly applied", failed: "Last fix failed" }[run.status];
  return (
    <Callout tone={tone} title={`${label} · ${when(run.createdAt)}${run.startedBy ? ` · ${run.startedBy}` : ""}`}>
      {run.kind === "upgrade" ? `Upgrade v${run.fromVersion ?? "?"} → v${run.toVersion}: ` : ""}{run.steps.length} change(s){run.verifiedAt ? ", verified by a second check" : ""}.{run.error ? ` ${run.error}` : ""}
      {run.refilled > 0 && <> {run.refilled} record(s) written again from AgentSDR.</>}
      {run.lost.length > 0 && (
        <p className="mt-1">Recreated empty (their values lived only in Baserow): {run.lost.map((l) => `${l.table} → ${l.field}`).join(", ")}.</p>
      )}
      {failed.length > 0 && (
        <ul className="mt-1 list-disc pl-4">
          {failed.slice(0, 8).map((s, i) => <li key={i}>{s.action.name}: {s.error}</li>)}
        </ul>
      )}
    </Callout>
  );
}

function Prompt({ title, text }: { title: string; text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <p className="text-label-xs text-text-sub-600">{title}</p>
        <Button.Root size="xxsmall" variant="neutral" mode="stroke"
          onClick={() => void navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); })}>
          {copied ? "Copied" : "Copy"}
        </Button.Root>
      </div>
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-lg bg-bg-weak-50 p-3 text-paragraph-xs text-text-strong-950">{text}</pre>
    </div>
  );
}

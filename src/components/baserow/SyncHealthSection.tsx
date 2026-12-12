"use client";

import { useEffect, useState } from "react";
import * as Button from "@/components/alignui/button";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { useDialogs } from "@/components/DialogProvider";
import { Callout } from "@/components/settings/SettingsKit";
import { Pill } from "@/components/social/kit";
import type { SyncHealth, SyncSwitchResult } from "@/lib/baserow/sync/admin.server";
import { baserowApi, useAction } from "./kit";

const SHORT: Record<string, string> = { leads_crm: "Leads & CRM", campaigns: "Campaigns & Analytics" };
const DIRECTION: Record<string, string> = { push: "AgentSDR → Baserow", pull: "Baserow → AgentSDR", both: "Both ways" };
const STATUS_LABEL: Record<string, string> = {
  pending: "queued", processing: "sending", uncertain: "uncertain", reconciling: "checking", synced: "synced",
  retry_wait: "retrying", conflict: "conflict", manual_review: "needs review", blocked: "blocked", dead_letter: "failed",
};
const KIND_LABEL: Record<string, string> = {
  field: "Both changed", identity: "Different person", copied_row: "Copied row", unauthorized_row: "Row not allowed",
  duplicate: "Duplicate", remote_delete: "Deleted in Baserow", invalid_value: "Value refused", remote_newer: "Baserow is ahead",
};

const show = (value: unknown) => (value === null || value === undefined || value === "" ? "—" : typeof value === "string" ? value : JSON.stringify(value));

/**
 * Sync health (plan §3.2): switch each workspace's sync on or off, see each
 * table's queue, and answer what the sync could not decide on its own.
 * Loads from AgentSDR's own tables; never calls Baserow except to switch.
 */
export function SyncHealthSection() {
  const dialogs = useDialogs();
  const [health, setHealth] = useState<SyncHealth | null>(null);
  const { busy, error, notice, run } = useAction();
  const load = async () => setHealth(await baserowApi<SyncHealth>("sync"));
  useEffect(() => { void run("load", load); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function toggle(purpose: string, enabled: boolean) {
    if (enabled) {
      const ok = await dialogs.confirm({
        title: `Sync ${SHORT[purpose] ?? purpose} with Baserow?`,
        description: "Every row of its synced tables is written to Baserow, then kept up to date; changes made in Baserow come back by field owner. You can switch it off at any time.",
        confirmLabel: "Switch on",
      });
      if (!ok) return;
    }
    await run(`switch:${purpose}`, () => baserowApi<SyncSwitchResult>("sync/workspaces", { body: { purpose, enabled } }), (r) => {
      void load();
      const hooks = r.webhooks.filter((w) => !w.ok).map((w) => `${w.table}: ${w.note}`);
      return (enabled ? `Sync on; ${r.queued.toLocaleString("en-US")} rows queued.` : "Sync off.") + (hooks.length ? ` Webhooks: ${hooks.join(" · ")}` : "");
    });
  }

  return (
    <Frame>
      <FrameHeader
        title="Sync health"
        description="Whether each workspace syncs with Baserow, each table's queue, and what needs a person. Off until you switch it on."
        actions={<Button.Root size="small" variant="neutral" mode="stroke" disabled={busy !== null} onClick={() => void run("load", load)}>{busy === "load" ? "Loading…" : "Refresh"}</Button.Root>}
      />
      {(error || notice) && (
        <FramePanel>
          {error && <Callout tone="error">{error}</Callout>}
          {notice && <Callout tone="success">{notice}</Callout>}
        </FramePanel>
      )}
      {health && !health.workspaces.length && (
        <FramePanel><p className="text-paragraph-sm text-text-sub-600">Point Leads &amp; CRM or Campaigns &amp; Analytics at a Baserow database first.</p></FramePanel>
      )}
      {health?.workspaces.map((w) => (
        <FramePanel key={w.purpose} className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-label-md text-text-strong-950">{SHORT[w.purpose] ?? w.name}</span>
            <Pill tone={w.enabled ? "success" : "neutral"}>{w.enabled ? "Syncing" : "Off"}</Pill>
            {w.enabled && w.enabledAt && <span className="text-paragraph-xs text-text-sub-600">since {new Date(w.enabledAt).toLocaleString()}{w.enabledBy ? ` by ${w.enabledBy}` : ""}</span>}
            {w.circuit.state !== "closed" && <Pill tone="warning">Baserow is failing: paused{w.circuit.until ? ` until ${new Date(w.circuit.until).toLocaleTimeString()}` : ""}</Pill>}
            <span className="ml-auto" />
            <Button.Root size="xsmall" variant={w.enabled ? "neutral" : "primary"} mode={w.enabled ? "stroke" : "filled"} disabled={busy !== null || !w.tables.some((t) => t.linked)}
              onClick={() => void toggle(w.purpose, !w.enabled)}>
              {busy === `switch:${w.purpose}` ? "Working…" : w.enabled ? "Switch off" : "Switch on"}
            </Button.Root>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-paragraph-xs">
              <thead className="text-label-xs text-text-sub-600">
                <tr><th className="py-1 pr-3 font-medium">Table</th><th className="py-1 pr-3 font-medium">Direction</th><th className="py-1 pr-3 font-medium">Rows linked</th><th className="py-1 pr-3 font-medium">Queue</th><th className="py-1 pr-3 font-medium">Last checked</th><th className="py-1 font-medium">Webhook</th></tr>
              </thead>
              <tbody>
                {w.tables.map((t) => {
                  const queue = Object.entries(t.counts).filter(([status, n]) => status !== "synced" && n);
                  return (
                    <tr key={t.id} className="border-t border-stroke-soft-200">
                      <td className="py-1.5 pr-3 text-text-strong-950">{t.name}{!t.linked && <span className="text-text-sub-600"> (not found in Baserow)</span>}</td>
                      <td className="py-1.5 pr-3 text-text-sub-600">{DIRECTION[t.direction] ?? t.direction}</td>
                      <td className="py-1.5 pr-3 tabular-nums">{t.rows.toLocaleString("en-US")}</td>
                      <td className="py-1.5 pr-3">{queue.length ? queue.map(([status, n]) => `${n} ${STATUS_LABEL[status] ?? status}`).join(", ") : <span className="text-text-sub-600">up to date</span>}</td>
                      <td className="py-1.5 pr-3 text-text-sub-600">
                        {t.reconcile.error ? <span className="text-error-base">{t.reconcile.error}</span>
                          : t.reconcile.at ? <>{new Date(t.reconcile.at).toLocaleString()}{t.reconcile.drift ? `, ${t.reconcile.drift} repaired` : ""}</> : "not yet"}
                      </td>
                      <td className="py-1.5 text-text-sub-600">{t.direction === "push" ? "not needed" : t.webhook ? "registered" : "none (reconciler)"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </FramePanel>
      ))}
      {health && (health.inbox.waiting > 0 || health.inbox.failed > 0) && (
        <FramePanel><p className="text-paragraph-xs text-text-sub-600">Baserow events: {health.inbox.waiting} waiting, {health.inbox.failed} failed after retries.</p></FramePanel>
      )}
      {health && health.conflicts.length > 0 && (
        <FramePanel className="flex flex-col gap-2">
          <span className="text-label-sm text-text-strong-950">Needs a decision ({health.conflicts.length})</span>
          {health.conflicts.map((c) => (
            <div key={c.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-stroke-soft-200 px-3 py-2 text-paragraph-xs">
              <Pill tone="warning">{KIND_LABEL[c.kind] ?? c.kind}</Pill>
              <span className="text-text-strong-950">{c.table}{c.baserowRowId ? ` row ${c.baserowRowId}` : ""}{c.field ? ` · ${c.field}` : ""}</span>
              {c.field && <span className="text-text-sub-600">AgentSDR: {show(c.agentsdrValue)} · Baserow: {show(c.baserowValue)}</span>}
              {c.detail && <span className="text-text-sub-600">{c.detail}</span>}
              <span className="ml-auto flex gap-1">
                {c.kind === "remote_delete" && c.entityId && (
                  <Button.Root size="xxsmall" variant="primary" mode="lighter" disabled={busy !== null} onClick={() => void run(`c:${c.id}`, () => baserowApi("sync/conflicts/" + c.id, { body: { answer: "recreate" } }), () => { void load(); return "The row will be put back in Baserow."; })}>Put back</Button.Root>
                )}
                {c.kind !== "remote_delete" && c.entityId && (
                  <Button.Root size="xxsmall" variant="primary" mode="lighter" disabled={busy !== null} onClick={() => void run(`c:${c.id}`, () => baserowApi("sync/conflicts/" + c.id, { body: { answer: "keep_agentsdr" } }), () => { void load(); return "AgentSDR's value will be written to Baserow."; })}>Use AgentSDR&apos;s</Button.Root>
                )}
                <Button.Root size="xxsmall" variant="neutral" mode="stroke" disabled={busy !== null} onClick={() => void run(`c:${c.id}`, () => baserowApi("sync/conflicts/" + c.id, { body: { answer: "dismiss" } }), () => { void load(); })}>Dismiss</Button.Root>
              </span>
            </div>
          ))}
        </FramePanel>
      )}
      {health && health.problems.length > 0 && (
        <FramePanel className="flex flex-col gap-2">
          <span className="text-label-sm text-text-strong-950">Stuck rows ({health.problems.length})</span>
          {health.problems.map((p) => (
            <div key={p.id} className="flex flex-wrap items-center gap-2 text-paragraph-xs">
              <Pill tone={p.status === "dead_letter" || p.status === "blocked" ? "error" : "warning"}>{STATUS_LABEL[p.status] ?? p.status}</Pill>
              <span className="text-text-strong-950">{p.table}</span>
              <span className="text-text-sub-600">{p.error ?? p.errorCode ?? ""}{p.attempts ? ` (${p.attempts} attempts)` : ""}</span>
              <Button.Root className="ml-auto" size="xxsmall" variant="neutral" mode="stroke" disabled={busy !== null} onClick={() => void run(`p:${p.id}`, () => baserowApi(`sync/outbox/${p.id}/retry`, { method: "POST" }), () => { void load(); return "Queued again."; })}>Try again</Button.Root>
            </div>
          ))}
        </FramePanel>
      )}
    </Frame>
  );
}

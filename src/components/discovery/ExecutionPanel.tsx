"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { RiPauseLine, RiPlayLine, RiRefreshLine, RiStopLine } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";
import type { ExecutionMonitor } from "@/lib/discovery/execution/monitor";
import { ProfileList } from "./ProfileList";
import { batchStatus, batchTarget, isMoving, money, runStatus, runSummary, stopReason } from "./runView";

type Action = "approve_signalhire" | "start" | "pause" | "resume" | "cancel" | "retry" | "advance" | "review_identity";
const POLL_MS = 5_000;
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function ExecutionPanel({ campaignId, monitor, fixtures, live, canEdit }: {
  campaignId: string; monitor: ExecutionMonitor; fixtures: boolean; live: boolean; canEdit: boolean;
}) {
  const router = useRouter();
  const [view, setView] = useState(monitor);
  const [selectedProfiles, setSelectedProfiles] = useState<string[]>([]);
  const [busy, setBusy] = useState<Action | "load" | null>(null);
  const [error, setError] = useState("");
  const startKey = useRef<string | null>(null);
  const execution = view.selected;
  const status = execution?.status;
  const terminal = !status || status === "completed" || status === "cancelled";
  const liveRun = execution?.mode === "live";
  const real = liveRun || execution?.mode === "live_recovery";
  const moving = isMoving(status);
  const controlsShown = canEdit && (live || fixtures || liveRun);
  const endpoint = "/api/lead-discovery/campaigns/" + campaignId + "/execution";
  const approval = view.signalHire;
  const canApprove = Boolean(approval && canEdit && view.approved && view.revision === execution?.revision);
  const approvedIds = new Set(approval?.approvedIds);
  const availableIds = approval?.profileIds.filter((id) => !approvedIds.has(id)) ?? [];
  const allSelected = availableIds.length > 0 && selectedProfiles.length === availableIds.length;
  const summary = runSummary(view);
  const executionId = execution?.id;

  // A live run works in the background, a page every few seconds: follow it while it moves.
  useEffect(() => {
    if (!liveRun || !moving || !executionId) return;
    let active = true;
    const timer = setInterval(() => {
      fetch(endpoint + "?executionId=" + executionId).then((response) => response.ok ? response.json() : null)
        .then((result) => { if (active && result) setView(result); }).catch(() => undefined);
    }, POLL_MS);
    return () => { active = false; clearInterval(timer); };
  }, [endpoint, executionId, liveRun, moving]);

  async function request(action?: Action, id?: string, batchId?: string) {
    setBusy(action ?? "load");
    setError("");
    try {
      const target = id ? endpoint + "?executionId=" + id : endpoint;
      if (action === "start") startKey.current ??= crypto.randomUUID();
      const payload = action === "start" ? { action, revision: view.revision, requestKey: startKey.current }
        : { action, executionId, ...(batchId ? { batchId } : {}),
          ...(action === "approve_signalhire" ? { snapshot: approval?.snapshot, selection: allSelected ? "all" : selectedProfiles } : {}),
          ...(action === "retry" ? { expectedAttempt: view.batches.find((batch) => batch.status === "failed")?.attempt } : {}) };
      const response = await fetch(target, action ? {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      } : undefined);
      // A crash before the route's own handler answers with an empty body: report it, not a JSON parse error.
      const result = await response.json().catch(() => null);
      if (!response.ok || !result) throw new Error(result?.error ?? "Could not load the run. Reload the page and try again.");
      setView(result);
      setSelectedProfiles([]);
      if (action === "start") startKey.current = null;
      if (action) router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load the run.");
    } finally {
      setBusy(null);
    }
  }

  const controls: { action: Action; title: string; show: boolean; icon?: typeof RiPlayLine; primary?: boolean }[] = [
    { action: "start", title: live ? (execution ? "Run again" : "Start discovery") : "Start fixture run", show: terminal && view.approved, icon: RiPlayLine, primary: true },
    { action: "pause", title: "Pause", show: status === "queued" || status === "running" || status === "reconciling", icon: RiPauseLine },
    { action: "resume", title: "Resume", show: status === "paused", icon: RiPlayLine, primary: true },
    { action: "retry", title: "Retry failed keyword", show: status === "failed", icon: RiRefreshLine, primary: true },
    { action: "cancel", title: "Stop run", show: !terminal && status !== "cancelling", icon: RiStopLine },
    // Live: restarts the background driver after a server restart (a no-op while it runs).
    { action: "advance", title: liveRun ? "Continue" : status === "reconciling" || status === "cancelling" ? "Reconcile fixture batch" : "Process next fixture batch",
      show: moving, primary: !liveRun },
  ];
  const visible = controls.filter((control) => control.show);
  const state = runStatus(status);

  return <section id="discovery-execution" className="space-y-5 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-5" aria-labelledby="execution-heading">
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="execution-heading" className="text-label-md">Discovery run</h2>
          <Badge.Root variant="lighter" size="medium" color={state.color}>{moving && <Badge.Dot />}{state.label}</Badge.Root>
          {execution && !real && <Badge.Root variant="lighter" size="medium" color="gray">Sample data</Badge.Root>}
        </div>
        <p className="max-w-prose text-paragraph-sm text-text-sub-600">{intro(execution?.mode, live, Boolean(execution))}</p>
      </div>
      {controlsShown && visible.length > 0 && <div className="flex flex-wrap gap-2">
        {visible.map(({ action, title, icon: Icon, primary }) =>
          <button type="button" className={primary ? primaryClass : buttonClass} key={action} disabled={busy !== null}
            onClick={() => void request(action)}>{Icon && <Icon className="size-4" aria-hidden />}{busy === action ? "Working…" : title}</button>)}
      </div>}
    </header>
    {!view.approved && <p className="rounded-lg bg-bg-weak-50 p-3 text-paragraph-sm text-text-sub-600">Approve the current revision to start discovery.</p>}
    {error && <p role="alert" className="rounded-lg bg-error-lighter p-3 text-paragraph-sm text-error-dark">{error}</p>}

    {execution ? <>
      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-stroke-soft-200 bg-stroke-soft-200 sm:grid-cols-4">
        {([
          ["Profiles saved", String(summary.saved)],
          ["Keywords done", `${summary.done} of ${summary.keywords}`],
          ["Pages searched", String(summary.pages)],
          [real ? "Spent" : "Simulated cost", money(summary.spent)],
        ] as const).map(([label, value]) => <div key={label} className="bg-bg-white-0 p-3">
          <dt className="text-paragraph-xs text-text-sub-600">{label}</dt>
          <dd className="mt-0.5 text-label-lg tabular-nums">{value}</dd>
        </div>)}
      </dl>
      {moving && summary.current && <p role="status" className="text-paragraph-sm text-text-sub-600">
        Searching keyword {summary.current.position} of {summary.keywords}: <span className="text-text-strong-950">{keywordLabel(summary.current.reference)}</span>
        {` · page ${summary.current.pages + 1}`}
      </p>}
      {summary.duplicates > 0 && <p className="text-paragraph-xs text-text-sub-600">{summary.duplicates} profiles were already in People and were skipped.</p>}

      <section aria-labelledby="keywords-heading" className="space-y-2">
        <h3 id="keywords-heading" className="text-label-sm">Keywords</h3>
        <ol className="divide-y divide-stroke-soft-200 rounded-lg border border-stroke-soft-200">
          {view.batches.map((batch) => {
            const tone = batchStatus(batch.status);
            const why = batch.status === "completed" || batch.status === "failed" ? stopReason(batch.disposition) : null;
            const target = batchTarget(batch);
            return <li key={batch.id} className="grid grid-cols-[1.5rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 px-3 py-2 text-paragraph-sm sm:grid-cols-[1.5rem_minmax(0,1fr)_auto_auto]">
              <span className="text-right text-paragraph-xs tabular-nums text-text-soft-400">{batch.position}</span>
              <span className="truncate" title={batch.reference ?? undefined}>{keywordLabel(batch.reference)}</span>
              <span className="col-start-2 row-start-2 text-paragraph-xs tabular-nums text-text-sub-600 sm:col-start-3 sm:row-start-1">
                {batch.pages > 0 ? `${batch.pages} ${batch.pages === 1 ? "page" : "pages"} · ${batch.saved}${target ? " of " + target : ""} new` : batch.status === "queued" ? "Not started" : "Page 1"}{why && ` · ${why}`}
              </span>
              <span className="col-start-3 row-start-1 sm:col-start-4"><Badge.Root variant="lighter" size="medium" color={tone.color}>{tone.label}</Badge.Root></span>
              {controlsShown && (batch.disposition === "ambiguous" || batch.disposition === "insufficient") &&
                <button type="button" className="text-paragraph-xs underline" disabled={busy !== null}
                  aria-label={"Review and keep keyword " + batch.position + " excluded"}
                  onClick={() => void request("review_identity", undefined, batch.id)}>Keep excluded</button>}
            </li>;
          })}
        </ol>
      </section>

      <section aria-labelledby="profiles-heading" className="space-y-2">
        <h3 id="profiles-heading" className="text-label-sm">{real ? "Profiles found" : "Sample profiles"} <span className="text-text-sub-600">({view.keywordProfiles.length})</span></h3>
        {approval && approval.count > 0 && <div className="flex flex-wrap items-center gap-2 rounded-lg bg-bg-weak-50 p-3 text-paragraph-sm">
          <span role="status" className="flex-1">SignalHire enrichment: {approvedIds.size} of {approval.count} approved.</span>
          {canApprove && availableIds.length > 0 && <>
            <button type="button" className={buttonClass} disabled={busy !== null}
              onClick={() => setSelectedProfiles(allSelected ? [] : availableIds)}>{allSelected ? "Clear selection" : "Select all"}</button>
            <button type="button" className={primaryClass} disabled={busy !== null || !selectedProfiles.length}
              onClick={() => void request("approve_signalhire")}>Approve {selectedProfiles.length} for SignalHire</button>
          </>}
        </div>}
        {view.keywordProfiles.length === 0
          ? <p className="rounded-lg border border-dashed border-stroke-soft-200 p-6 text-center text-paragraph-sm text-text-sub-600">
            {moving ? "Profiles appear here as each page is saved." : "This run saved no new profiles."}</p>
          : <ProfileList profiles={view.keywordProfiles} showCrm={real}
            selection={canApprove ? { available: new Set(availableIds), approved: approvedIds, chosen: selectedProfiles,
              disabled: busy !== null, onChange: setSelectedProfiles } : undefined} />}
      </section>

      <details className="group rounded-lg border border-stroke-soft-200">
        <summary className="cursor-pointer px-3 py-2 text-label-sm text-text-sub-600 group-open:border-b group-open:border-stroke-soft-200">Run details</summary>
        <div className="space-y-4 p-3">
          {view.history.length > 1 && <label className="block text-paragraph-sm">Earlier runs
            <select className={inputClass} value={executionId ?? ""} disabled={busy !== null} onChange={(event) => void request(undefined, event.target.value)}>
              {view.history.map((entry) => <option key={entry.id} value={entry.id}>
                {when(entry.created_at)} · revision {entry.revision} · {runStatus(entry.status).label}
              </option>)}
            </select>
          </label>}
          <dl className="grid grid-cols-2 gap-3 text-paragraph-sm sm:grid-cols-3">
            {([
              ["Spending cap", execution.budget_micros === null ? "None" : money(execution.budget_micros)],
              ["Reserved now", money(view.budget.reserved)], ["In flight", money(view.budget.in_flight)],
              ["Settled", money(view.budget.settled)], ["Released", money(view.budget.released)],
              ["Remaining", view.budget.remaining === null ? "No cap" : money(view.budget.remaining)],
            ] as const).map(([key, value]) => <div key={key}>
              <dt className="text-paragraph-xs text-text-sub-600">{key}</dt><dd className="tabular-nums">{value}</dd>
            </div>)}
          </dl>
          <ol className="max-h-64 space-y-1 overflow-y-auto text-paragraph-xs text-text-sub-600">{view.checkpoints.map((entry) => <li key={entry.id}>
            <time dateTime={entry.created_at} className="tabular-nums">{when(entry.created_at)}</time>
            <span className="ml-2 capitalize text-text-strong-950">{entry.event.replaceAll("_", " ")}{entry.page && " · page " + entry.page}</span>
          </li>)}</ol>
          <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => void request(undefined, executionId)}>
            <RiRefreshLine className="size-4" aria-hidden />{busy === "load" ? "Refreshing…" : "Refresh"}</button>
        </div>
      </details>
    </> : <p className="rounded-lg border border-dashed border-stroke-soft-200 p-6 text-center text-paragraph-sm text-text-sub-600">
      No runs yet.{view.approved && controlsShown ? " Start discovery to search your keywords." : ""}</p>}
  </section>;
}

function intro(mode: string | undefined, live: boolean, ran: boolean) {
  if (mode === "live" || (!ran && live)) return "Searches Google for LinkedIn profiles through Apify, about 10 a page, one page every few seconds. Each page counts for 10 new people: a keyword keeps searching past people already found until it has pages × 10 new ones (or Google runs out), then the next keyword starts. Every new person is saved to People and the CRM.";
  if (mode === "live_recovery") return "Recovered from verified Apify runs. Profiles are linked to their CRM records.";
  return "Connect Apify (Settings → Integrations) to search live. Fixture runs use sample people and simulated costs.";
}

/** "site:linkedin.com/in IT services Head of L&D India" → "IT services Head of L&D India". */
function keywordLabel(reference: string | null) {
  return reference?.replace(/^site:linkedin\.com\/in\s+/i, "") ?? "Sample profile";
}

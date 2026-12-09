"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";
import type { ExecutionMonitor } from "@/lib/discovery/execution/monitor";

type Action = "start" | "pause" | "resume" | "cancel" | "retry" | "advance" | "review_identity";
const label = (value: string) => value.replaceAll("_", " ");
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });
const amount = (value: string | null) => value === null ? "—" : usd.format(Number(value) / 1_000_000);

export function ExecutionPanel({ campaignId, monitor, fixtures, canEdit }: {
  campaignId: string; monitor: ExecutionMonitor; fixtures: boolean; canEdit: boolean;
}) {
  const router = useRouter();
  const [view, setView] = useState(monitor);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const startKey = useRef<string | null>(null);
  const execution = view.selected;
  const status = execution?.status;
  const terminal = !status || status === "completed" || status === "cancelled";
  const endpoint = "/api/lead-discovery/campaigns/" + campaignId + "/execution";

  async function request(action?: Action, id?: string, batchId?: string) {
    setBusy(true);
    setError("");
    try {
      const target = id ? endpoint + "?executionId=" + id : endpoint;
      if (action === "start") startKey.current ??= crypto.randomUUID();
      const payload = action === "start" ? { action, revision: view.revision, requestKey: startKey.current }
        : { action, executionId: execution?.id, ...(batchId ? { batchId } : {}),
          ...(action === "retry" ? { expectedAttempt: view.batches.find((batch) => batch.status === "failed")?.attempt } : {}) };
      const response = await fetch(target, action ? {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      } : undefined);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Could not load execution status.");
      setView(result);
      if (action === "start") startKey.current = null;
      if (action) router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load execution status.");
    } finally {
      setBusy(false);
    }
  }

  const controls: { action: Action; title: string; show: boolean }[] = [
    { action: "start", title: "Start fixture run", show: terminal && view.approved },
    { action: "advance", title: status === "reconciling" || status === "cancelling" ? "Reconcile fixture batch" : "Process next fixture batch",
      show: status === "queued" || status === "running" || status === "reconciling" || status === "cancelling" },
    { action: "pause", title: "Pause", show: status === "queued" || status === "running" || status === "reconciling" },
    { action: "resume", title: "Resume", show: status === "paused" },
    { action: "retry", title: "Retry failed batch", show: status === "failed" },
    { action: "cancel", title: "Cancel run", show: !terminal && status !== "cancelling" },
  ];

  return <section id="discovery-execution" className="space-y-4 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-5" aria-labelledby="execution-heading">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 id="execution-heading" className="text-label-md">Execution</h2>
      <button type="button" className={buttonClass} disabled={busy}
        onClick={() => void request(undefined, execution?.id)}>Refresh status</button>
    </div>
    <p className="text-paragraph-sm text-text-sub-600">Live discovery is unavailable. Fixture runs use sample identities and simulated costs.</p>
    {view.history.length > 0 && <label>Execution history
      <select className={inputClass} value={execution?.id ?? ""} disabled={busy} onChange={(event) => void request(undefined, event.target.value)}>
        {view.history.map((entry) => <option key={entry.id} value={entry.id}>
          {new Date(entry.created_at).toISOString().slice(0, 16).replace("T", " ")} UTC · Revision {entry.revision} · {label(entry.status)}
        </option>)}
      </select>
    </label>}
    {execution ? <>
      <p role="status" className="text-label-sm capitalize">Fixture run · {label(execution.status)} · Revision {execution.revision}</p>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {Object.entries(view.counts ?? {}).map(([key, total]) => <div key={key}>
          <dt className="text-paragraph-xs capitalize text-text-sub-600">{key === "reservations" ? "Identity reservations" : key === "review" ? "Needs identity review" : key}</dt>
          <dd className="text-label-md">{total}</dd>
        </div>)}
      </dl>
      <div className="space-y-2 border-t border-stroke-soft-200 pt-3">
        <h3 className="text-label-sm">Campaign fixture budget</h3>
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {([
            ["Approved cap", execution.budget_micros], ["Reserved", view.budget.reserved],
            ["In flight", view.budget.in_flight], ["Settled", view.budget.settled],
            ["Released", view.budget.released], ["Remaining", view.budget.remaining],
          ] as const).map(([key, value]) => <div key={key}>
            <dt className="text-paragraph-xs text-text-sub-600">{key}</dt><dd className="text-label-sm">{amount(value)}</dd>
          </div>)}
        </dl>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-paragraph-sm">
          <caption className="pb-2 text-left text-label-sm">Batch history</caption>
          <thead><tr>{["Batch", "Status", "Attempts", "Estimate", "Settled"].map((name) => <th key={name} scope="col" className="p-2">{name}</th>)}</tr></thead>
          <tbody>{view.batches.map((batch) => <tr key={batch.id} className="border-t border-stroke-soft-200">
            <th scope="row" className="p-2 font-normal">
              {batch.position}. {batch.reference ?? "Fixture profile"}
              {batch.chunk_size !== null && <div className="mt-1 text-paragraph-xs text-text-sub-600">
                {batch.chunk_size} profiles per processing batch · {batch.profile_cap === 0 ? "No profile-count limit" : `Up to ${batch.profile_cap} profiles per keyword`}
              </div>}
              {batch.pages > 0 && <div className="mt-1 text-paragraph-xs text-text-sub-600">
                {batch.pages} pages processed{batch.chunk_size !== null && ` · ${batch.saved} unique saved · ${batch.duplicates} duplicates skipped · ${batch.invalid} invalid`}
              </div>}
            </th>
            <td className="p-2">
              <span className="capitalize">{label(batch.status)}{batch.disposition && " · " + label(batch.disposition)}</span>
              {fixtures && canEdit && (batch.disposition === "ambiguous" || batch.disposition === "insufficient") &&
                <button type="button" className="mt-1 block underline" disabled={busy}
                  aria-label={"Review and keep batch " + batch.position + " excluded"}
                  onClick={() => void request("review_identity", undefined, batch.id)}>Keep excluded</button>}
            </td>
            <td className="p-2">{batch.attempt}</td><td className="p-2">{amount(batch.estimate_micros)}</td><td className="p-2">{amount(batch.settled_micros)}</td>
          </tr>)}</tbody>
        </table>
      </div>
      {view.keywordProfiles.length > 0 && <details className="rounded-lg border border-stroke-soft-200 p-3">
        <summary className="cursor-pointer text-label-sm">Saved fixture profiles</summary>
        <ul className="mt-2 space-y-1">{view.keywordProfiles.map(({ reference }) =>
          <li key={reference} className="break-all text-paragraph-sm">{reference}</li>)}</ul>
      </details>}
      <details className="rounded-lg border border-stroke-soft-200 p-3">
        <summary className="cursor-pointer text-label-sm">Checkpoint history</summary>
        <ol className="mt-2 space-y-1">{view.checkpoints.map((entry) => <li key={entry.id} className="text-paragraph-sm">
          <time dateTime={entry.created_at}>{new Date(entry.created_at).toISOString().slice(0, 19).replace("T", " ")} UTC</time>
          <span className="ml-2 capitalize">{label(entry.event)}{entry.page && " · page " + entry.page}</span>
        </li>)}</ol>
      </details>
    </> : <p className="text-paragraph-sm text-text-sub-600">No execution history yet.</p>}
    {fixtures && canEdit && <div className="flex flex-wrap gap-2">
      {controls.filter((control) => control.show).map(({ action, title }) =>
        <button type="button" className={action === "start" || action === "advance" ? primaryClass : buttonClass} key={action} disabled={busy}
          onClick={() => void request(action)}>{title}</button>)}
    </div>}
    {error && <p role="alert" className="text-paragraph-sm text-error-base">{error}</p>}
  </section>;
}

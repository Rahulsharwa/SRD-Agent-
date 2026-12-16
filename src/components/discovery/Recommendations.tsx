"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { RiSparklingLine } from "@remixicon/react";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";
import type { Novelty } from "@/lib/discovery/memory";
import type { recommendationHistory } from "@/lib/discovery/strategist";

type Recommendation = Awaited<ReturnType<typeof recommendationHistory>>[number];
const noveltyLabel = { new: "New search", related: "Related search", approved: "Approved · unexecuted", partial: "Partial · resumable",
  completed: "Previously completed", exhausted: "Provider confirmed exhaustion" } as const;
const blocked = (novelty: Novelty) => novelty.status === "completed" || novelty.status === "exhausted";
function History({ row }: { row: Novelty }) {
  return <><span className="font-medium">{noveltyLabel[row.status]}</span>
    {row.history && <p className="text-paragraph-xs text-text-sub-600">
      Revision {row.history.revision} · {row.history.details.pages.length ? "Pages " + row.history.details.pages.join(", ") : "No recorded pages"}
      {row.history.details.checkpoint && " · Checkpoint available"}
      {row.history.details.uniqueProfiles !== undefined && " · " + row.history.details.uniqueProfiles + " unique profiles"}
      {row.history.details.duplicateProfiles !== undefined && " · " + row.history.details.duplicateProfiles + " duplicates"}
      <span className="block">{row.firstExecutedAt ? "First run " + new Date(row.firstExecutedAt).toISOString().slice(0, 10) + " · " : ""}
        {row.history.state === "approved" ? "Approved " : "Latest record "}{new Date(row.history.occurred_at).toISOString().slice(0, 10)}</span></p>}
  </>;
}

export function Recommendations({ campaignId, revision, method, canEdit, dirty }: {
  campaignId: string; revision: number; method: "keyword" | "company"; canEdit: boolean; dirty: boolean;
}) {
  const router = useRouter();
  const autoSuggest = useSearchParams().get("suggest") === "keywords";
  const [set, setSet] = useState<Recommendation | null>(null);
  const [history, setHistory] = useState<Novelty[]>([]);
  const [selected, setSelected] = useState<number[]>([]);
  const [candidates, setCandidates] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pendingKey = useRef<string | null>(null);
  const path = "/api/lead-discovery/campaigns/" + campaignId + "/recommendations";
  useEffect(() => {
    // An answer that arrives after unmount (or a campaign change) is ignored rather than
    // aborted: aborting surfaced as an uncaught AbortError in the dev overlay.
    let active = true;
    fetch(path).then(async (response) => {
      if (!response.ok) throw new Error("Could not load discovery history.");
      const { sets, keywords } = await response.json();
      if (active) { setSet(sets[0] ?? null); setHistory(keywords); }
    }).catch((cause: unknown) => { if (active) setError(cause instanceof Error ? cause.message : "Could not load discovery history."); });
    return () => { active = false; };
  }, [path]);

  useEffect(() => {
    if (!autoSuggest || !canEdit || method !== "keyword" || revision !== 1) return;
    router.replace("/lead-discovery/campaigns/" + campaignId);
    const requestId = crypto.randomUUID();
    fetch(path, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "suggest", revision, requestId, candidateNames: [] }) })
      .then(async (response) => {
        const result = await response.json().catch(() => null);
        if (!response.ok || !result) throw new Error(result?.error);
        setSet(result);
      }).catch(() => setError("Could not generate suggestions. Retry from the strategist panel."));
  }, [autoSuggest, canEdit, campaignId, method, path, revision, router]);

  async function act(action: "suggest" | "apply") {
    setBusy(true); setError("");
    if (action === "suggest") pendingKey.current ??= crypto.randomUUID();
    try {
      const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "suggest" ? { action, revision, requestId: pendingKey.current,
          candidateNames: candidates.split(/\r?\n/).map((name) => name.trim()).filter(Boolean).slice(0, 50) }
          : { action, revision, requestId: set?.id, indexes: [...selected].sort((a, b) => a - b) }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result) throw new Error(result?.error ?? "Could not update recommendations.");
      if (action === "suggest") { setSet(result); setSelected([]); pendingKey.current = null; }
      else router.refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not update recommendations."); }
    finally { setBusy(false); }
  }

  const rows = method === "keyword"
    ? set?.payload.keywords.map((row) => ({ title: row.industry, detail: row.position + " · " + row.country,
      novelty: row.novelty, confidence: row.confidence, rationale: row.rationale, evidence: row.evidence }))
    : set?.payload.companies.map((row) => ({ title: row.name, detail: [row.domain, row.geography, row.industry].filter(Boolean).join(" · ") || "Domain, geography and industry unknown",
      novelty: null, confidence: row.confidence, rationale: row.rationale, evidence: row.evidence }));
  const selectable = rows?.flatMap((row, index) => row.novelty && blocked(row.novelty) ? [] : [index]) ?? [];
  const allChosen = selectable.length > 0 && selected.length === selectable.length;
  return <section className="space-y-4 border-t border-stroke-soft-200 pt-5" aria-labelledby="strategist-heading">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 id="strategist-heading" className="flex items-center gap-2 text-label-md"><RiSparklingLine className="size-[18px] text-primary-base" aria-hidden />Discovery Strategist</h3>
      <div className="flex items-center gap-3">
        <Link className="text-paragraph-sm text-text-sub-600 underline-offset-4 hover:underline" href="/agent-workflows?agent=discovery">Configure</Link>
        {canEdit && <button className={set ? buttonClass : primaryClass} type="button" disabled={busy || dirty} onClick={() => void act("suggest")}>
          {busy && !set ? "Suggesting…" : set ? "Suggest again" : method === "keyword" ? "Suggest keywords" : "Suggest companies"}</button>}
      </div>
    </div>
    <p className="text-paragraph-sm text-text-sub-600">Suggestions come from your approved organization targeting.{dirty && " Save your changes first."}</p>
    {canEdit && method === "company" && <label className="flex flex-col gap-1.5 text-paragraph-sm"><span className="text-label-sm">Candidate companies</span>
      <textarea className={inputClass} rows={3} value={candidates} placeholder="name | optional domain | geography | industry" onChange={(event) => setCandidates(event.target.value)} />
    </label>}
    {set && <>
      {set.payload.warnings.length > 0 && <div className="space-y-2 rounded-lg bg-warning-lighter p-3 text-paragraph-sm text-warning-dark">
        <ul className="list-inside list-disc">{set.payload.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
        {set.payload.warnings.some((warning) => warning.startsWith("Add organization targeting details")) &&
          <Link href="/settings/organization-intelligence" className={buttonClass}>Add targeting details</Link>}
      </div>}
      {rows?.length ? <>
        <div className="flex flex-wrap items-center gap-3 text-paragraph-sm">
          <span className="text-text-sub-600">{selected.length} of {rows.length} selected</span>
          {canEdit && selectable.length > 0 && <button className="text-primary-base underline-offset-4 hover:underline" type="button"
            onClick={() => setSelected(allChosen ? [] : selectable)}>{allChosen ? "Clear" : "Select all"}</button>}
        </div>
        <ul className="divide-y divide-stroke-soft-200 rounded-lg border border-stroke-soft-200">{rows.map((row, index) => {
          const enabled = canEdit && selectable.includes(index);
          return <li key={index}>
            <label className={"flex gap-3 px-3 py-2.5 " + (enabled ? "cursor-pointer hover:bg-bg-weak-50" : "opacity-70")}>
              <input type="checkbox" className="mt-1" aria-label={"Select " + row.title} checked={selected.includes(index)} disabled={!enabled}
                onChange={(event) => setSelected(event.target.checked ? [...selected, index] : selected.filter((value) => value !== index))} />
              <span className="min-w-0 flex-1 space-y-0.5">
                <span className="flex flex-wrap items-baseline gap-x-2">
                  <span className="text-label-sm">{row.title}</span><span className="text-paragraph-sm text-text-sub-600">{row.detail}</span>
                  {row.confidence !== null && <span className="ml-auto text-paragraph-xs tabular-nums text-text-sub-600">{row.confidence}% fit</span>}
                </span>
                {row.rationale && <span className="block text-paragraph-xs text-text-sub-600">{row.rationale}</span>}
                {row.novelty && row.novelty.status !== "new" && <span className="block text-paragraph-xs"><History row={row.novelty} /></span>}
              </span>
            </label>
          </li>;
        })}</ul>
        {canEdit && <button className={primaryClass} type="button" disabled={!selected.length || dirty || busy} onClick={() => void act("apply")}>
          Add {selected.length} {method === "keyword" ? (selected.length === 1 ? "keyword" : "keywords") : (selected.length === 1 ? "company" : "companies")} as a new revision</button>}
        <p className="text-paragraph-xs text-text-sub-600">
          {set.prompt_version ? "Prompt v" + set.prompt_version : "Starter prompt"} · {set.profile_version ? "knowledge v" + set.profile_version : "no approved knowledge"}
          {" · "}<Link href="/analytics/api-usage?provider=discovery-local&agent=discovery" className="underline-offset-4 hover:underline">usage</Link>
        </p>
      </> : <p className="text-paragraph-sm text-text-sub-600">No new suggestions in this set.</p>}
    </>}
    {history.some((item) => item.status !== "new") && <details className="rounded-lg border border-stroke-soft-200">
      <summary className="cursor-pointer px-3 py-2 text-label-sm text-text-sub-600">Keyword coverage so far</summary>
      <ol className="list-inside list-decimal space-y-2 p-3 text-paragraph-sm">{history.map((item, index) => <li key={index}><History row={item} /></li>)}</ol>
    </details>}
    {error && <p role="alert" className="rounded-lg bg-error-lighter p-3 text-paragraph-sm text-error-dark">{error}</p>}
  </section>;
}

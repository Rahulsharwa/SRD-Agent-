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
        const result = await response.json();
        if (!response.ok) throw new Error(result.error);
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
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Could not update recommendations.");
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
  return <section className="space-y-4 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-4" aria-label="Discovery Strategist">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="flex items-center gap-2 text-label-md"><RiSparklingLine size={18} aria-hidden />Discovery Strategist</h3>
      <Link className="text-paragraph-sm underline" href="/agent-workflows?agent=discovery">Configure agent</Link>
    </div>
    <p className="text-paragraph-sm text-text-sub-600">Suggestions are derived locally from approved organization targeting.</p>
    {canEdit && method === "company" && <label className="block text-paragraph-sm">Candidate companies (name | optional domain | geography | industry)
      <textarea className={inputClass} rows={3} value={candidates} onChange={(event) => setCandidates(event.target.value)} />
    </label>}
    {canEdit && <button className={primaryClass} type="button" disabled={busy || dirty} onClick={() => void act("suggest")}>
      {set ? "Regenerate suggestions" : method === "keyword" ? "AI Suggest Keywords" : "AI Suggest Companies"}</button>}
    {dirty && <p className="text-paragraph-sm">Save manual edits before requesting or applying suggestions.</p>}
    {history.some((item) => item.status !== "new") && <details className="rounded-lg border border-stroke-soft-200 p-3">
      <summary>Saved keyword coverage</summary><ol className="mt-2 list-inside list-decimal space-y-2 text-paragraph-sm">{history.map((item, index) => <li key={index}><History row={item} /></li>)}</ol>
    </details>}
    {set && <>
      <p className="text-paragraph-xs text-text-sub-600">
        {set.prompt_version ? "Published prompt v" + set.prompt_version : "Starter prompt"} · {set.profile_version ? "Approved knowledge v" + set.profile_version : "No approved knowledge"}
         · <Link href="/analytics/api-usage?provider=discovery-local&agent=discovery" className="underline">API usage ledger</Link>
      </p>
      {set.payload.warnings.some((warning) => warning.startsWith("Add organization targeting details")) &&
      <Link href="/settings/organization-intelligence" className={buttonClass}>Add organization targeting details</Link>}
      {set.payload.warnings.length > 0 && <ul className="list-inside list-disc rounded-lg bg-bg-weak-50 p-3 text-paragraph-sm">{set.payload.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>}
      {rows?.length ? <>
        <div className="flex flex-wrap items-center gap-2 text-paragraph-sm">
          <span>{rows.length} recommendations · {selected.length} selected</span>
          {canEdit && <><button className={buttonClass} type="button" onClick={() => setSelected(selectable)}>Select all</button>
            <button className={buttonClass} type="button" onClick={() => setSelected([])}>Deselect all</button></>}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-paragraph-sm">
            <caption className="sr-only">Recommendations</caption>
            <thead><tr>{["Select", method === "keyword" ? "Industry, position and country" : "Company", "Assessment", "History and rationale"].map((column) => <th scope="col" className="p-2" key={column}>{column}</th>)}</tr></thead>
            <tbody>{rows.map((row, index) => <tr key={index} className="border-t border-stroke-soft-200 align-top">
              <td className="p-2"><input type="checkbox" aria-label={"Select " + row.title} checked={selected.includes(index)}
                disabled={!canEdit || !selectable.includes(index)} onChange={(event) => setSelected(event.target.checked ? [...selected, index] : selected.filter((value) => value !== index))} /></td>
              <th scope="row" className="p-2 font-medium">{row.title}<p className="font-normal text-text-sub-600">{row.detail}</p></th>
              <td className="p-2">{method === "company" ? "Unverified" : "ICP fit: approved industry, buyer role and market match"}<p className="text-paragraph-xs">Relevance confidence: {row.confidence === null ? "Not enough information" : row.confidence + "%"}</p></td>
              <td className="p-2">{row.novelty && <History row={row.novelty} />}<p>{row.rationale}</p>
                <p className="text-paragraph-xs text-text-sub-600">{row.evidence.map((id) => set.payload.evidence[id]).join(" · ")}</p></td>
            </tr>)}</tbody>
          </table>
        </div>
        {canEdit && <button className={primaryClass} type="button" disabled={!selected.length || dirty || busy} onClick={() => void act("apply")}>
          Save {selected.length} selected {method === "keyword" ? "keywords as a new draft" : "companies to a new draft"}</button>}
      </> : <p className="text-paragraph-sm">No eligible recommendations in this set.</p>}
    </>}
    {error && <p role="alert" className="text-paragraph-sm text-error-base">{error}</p>}
  </section>;
}

"use client";

import Link from "next/link";
import { useState } from "react";
import { RiExternalLinkLine, RiPauseLine, RiPlayLine, RiRefreshLine, RiSearchLine } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import * as Switch from "@/components/alignui/switch";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";
import type { PipelineLead, PipelinePhase, PipelineView } from "@/lib/discovery/pipeline/types";
import { contactsLabel, leadStatus, PHASES, verdictLabel, verdictTone } from "./phases";

export type PipelineAction = "pause" | "resume" | "retry" | "enqueue_existing" | "run" | "switch";
const PAGE = 50;

/** One of phases 2-5: what it does, its numbers, its switch, and the leads that reached it. */
export function PipelinePanel({ phase, view, canEdit, busy, onAction }: {
  phase: PipelinePhase;
  view: PipelineView | null;
  canEdit: boolean;
  busy: string | null;
  onAction: (action: PipelineAction, extra?: Record<string, unknown>) => void;
}) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const meta = PHASES.find((item) => item.key === phase)!;
  if (!view) return <section className="rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-5">
    <p className="text-paragraph-sm text-text-sub-600">Loading the lead pipeline…</p>
  </section>;

  const on = view.switches[phase];
  const failedTotal = view.phases.enrich.failed + view.phases.verify.failed + view.phases.sync.failed;
  const needle = query.trim().toLowerCase();
  const leads = needle ? view.leads.filter((lead) => [lead.name, lead.company, lead.jobTitle, lead.email1, lead.outreachEmail]
    .some((value) => value?.toLowerCase().includes(needle))) : view.leads;
  const stats = phaseStats(phase, view);
  const working = view.active?.stage === phase && !view.paused;

  return <section className="space-y-4 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-5" aria-labelledby="phase-heading">
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 max-w-prose space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="phase-heading" className="text-label-md">{meta.label}</h2>
          {!on ? <Badge.Root variant="lighter" size="medium" color="gray">Off</Badge.Root>
            : view.paused ? <Badge.Root variant="lighter" size="medium" color="orange">Paused</Badge.Root>
            : working ? <Badge.Root variant="lighter" size="medium" color="blue"><Badge.Dot />Working</Badge.Root>
            : null}
          {phase === "enrich" && view.creditsLeft !== null && <span className="text-paragraph-xs text-text-sub-600">{view.creditsLeft} SignalHire credits left</span>}
        </div>
        <p className="text-paragraph-sm text-text-sub-600">{meta.description}</p>
      </div>
      {canEdit && <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 rounded-lg px-2 py-1 text-label-sm text-text-sub-600">
          <Switch.Root checked={on} disabled={busy !== null} aria-label={`${meta.label} on`}
            onCheckedChange={(next) => onAction("switch", { phase, on: next })} />
          {on ? "On" : "Off"}
        </label>
        {view.paused
          ? <button type="button" className={primaryClass} disabled={busy !== null} onClick={() => onAction("resume")}>
            <RiPlayLine className="size-4" aria-hidden />{busy === "resume" ? "Working…" : "Resume pipeline"}</button>
          : <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => onAction("pause")}>
            <RiPauseLine className="size-4" aria-hidden />{busy === "pause" ? "Working…" : "Pause pipeline"}</button>}
      </div>}
    </header>

    {view.paused && view.note && <p role="status" className="rounded-lg bg-warning-lighter p-3 text-paragraph-sm text-warning-dark">{view.note}</p>}
    {!on && <p className="rounded-lg bg-bg-weak-50 p-3 text-paragraph-sm text-text-sub-600">This phase is off: leads wait here until it is switched on. The phases before it keep working.</p>}

    <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-stroke-soft-200 bg-stroke-soft-200 sm:grid-cols-4">
      {stats.map(([label, value]) => <div key={label} className="bg-bg-white-0 p-3">
        <dt className="text-paragraph-xs text-text-sub-600">{label}</dt>
        <dd className="mt-0.5 text-label-lg tabular-nums">{value}</dd>
      </div>)}
    </dl>

    {working && view.active && <p role="status" className="text-paragraph-sm text-text-sub-600">
      Now: <span className="text-text-strong-950">{view.active.name}</span></p>}

    {canEdit && (view.stuckUnqueued > 0 || failedTotal > 0) && <div className="flex flex-wrap gap-2">
      {view.stuckUnqueued > 0 && <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => onAction("enqueue_existing")}>
        {busy === "enqueue_existing" ? "Working…" : `Add ${view.stuckUnqueued} earlier ${view.stuckUnqueued === 1 ? "profile" : "profiles"} to the pipeline`}</button>}
      {failedTotal > 0 && <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => onAction("retry")}>
        <RiRefreshLine className="size-4" aria-hidden />{busy === "retry" ? "Working…" : `Retry ${failedTotal} failed`}</button>}
    </div>}

    <section aria-labelledby="phase-leads" className="space-y-2">
      <h3 id="phase-leads" className="text-label-sm">Leads</h3>
      {view.leads.length > 8 && <label className="relative block">
        <span className="sr-only">Search leads</span>
        <RiSearchLine className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-text-soft-400" aria-hidden />
        <input className={inputClass + " pl-9"} type="search" placeholder="Search name, company or email"
          value={query} onChange={(event) => { setQuery(event.target.value); setLimit(PAGE); }} />
      </label>}
      {view.leads.length === 0 ? <p className="rounded-lg bg-bg-weak-50 p-4 text-center text-paragraph-sm text-text-sub-600">{emptyText(phase, view)}</p>
        : leads.length === 0 ? <p className="py-6 text-center text-paragraph-sm text-text-sub-600">No leads match “{query}”.</p>
        : <ul className="divide-y divide-stroke-soft-200 rounded-lg border border-stroke-soft-200">
          {leads.slice(0, limit).map((lead) => <LeadRow key={lead.id} lead={lead} phase={phase} />)}
        </ul>}
      {leads.length > limit && <button type="button" className={buttonClass} onClick={() => setLimit(limit + PAGE)}>
        Show {Math.min(PAGE, leads.length - limit)} more</button>}
    </section>
  </section>;
}

function LeadRow({ lead, phase }: { lead: PipelineLead; phase: PipelinePhase }) {
  const status = leadStatus(lead, phase);
  const role = [lead.jobTitle, lead.company].filter(Boolean).join(" at ");
  return <li className="px-3 py-2.5">
    <div className="flex items-start gap-3">
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-label-sm text-text-strong-950">{lead.name}</span>
          <a href={lead.linkedinUrl} target="_blank" rel="noreferrer" className="shrink-0 text-text-soft-400 hover:text-text-sub-600" aria-label={`${lead.name} on LinkedIn`}>
            <RiExternalLinkLine className="size-3.5" aria-hidden /></a>
        </div>
        {role && <p className="truncate text-paragraph-xs text-text-sub-600">{role}{lead.location && ` · ${lead.location}`}</p>}
        <PhaseDetail lead={lead} phase={phase} />
      </div>
      <Badge.Root variant="lighter" size="medium" color={status.tone} className="shrink-0">{status.moving && <Badge.Dot />}{status.label}</Badge.Root>
    </div>
  </li>;
}

function PhaseDetail({ lead, phase }: { lead: PipelineLead; phase: PipelinePhase }) {
  const muted = "text-paragraph-xs text-text-sub-600";
  if (phase === "enrich") {
    if (lead.enrichStatus !== "done") return lead.lastError && lead.stage === "enrich" ? <p className={muted}>{lead.lastError}</p> : null;
    return <details className="group">
      <summary className={muted + " cursor-pointer select-none hover:text-text-strong-950"}>{contactsLabel(lead)}{lead.email1 && ` · ${lead.email1}`}</summary>
      <dl className="mt-1.5 grid gap-x-4 gap-y-1 rounded-lg bg-bg-weak-50 p-2.5 text-paragraph-xs sm:grid-cols-[auto_minmax(0,1fr)]">
        {([["Email 1", lead.email1], ["Email 2", lead.email2], ["Mobile", lead.mobile1], ["Hook", lead.researchHook]] as const)
          .filter(([, value]) => value).map(([label, value]) => <div key={label} className="contents">
            <dt className="text-text-soft-400">{label}</dt><dd className="min-w-0 break-words text-text-strong-950">{value}</dd>
          </div>)}
      </dl>
    </details>;
  }
  if (phase === "verify") {
    if (!lead.emailChecks.length) return lead.email1 ? <p className={muted}>{lead.email1}{lead.email2 && ` · then ${lead.email2}`}</p> : null;
    return <ul className="flex flex-wrap gap-1.5 pt-0.5">
      {lead.emailChecks.map((check) => <li key={check.email} className="flex min-w-0 items-center gap-1.5 text-paragraph-xs">
        <span className="truncate text-text-strong-950">{check.email}</span>
        <Badge.Root variant="lighter" size="small" color={verdictTone(check.status)}>{verdictLabel(check.status)}</Badge.Root>
      </li>)}
    </ul>;
  }
  if (phase === "research") {
    if (lead.researchStatus === "failed") return lead.lastError ? <p className={muted}>{lead.lastError}</p> : null;
    if (!lead.researchSummary) return null;
    return <div className="space-y-1 pt-0.5">
      {(lead.icpFit || lead.temperature) && <div className="flex flex-wrap gap-1.5">
        {lead.icpFit && <Badge.Root variant="lighter" size="small" color={lead.icpFit === "High" ? "green" : lead.icpFit === "Medium" ? "blue" : "gray"}>ICP {lead.icpFit}</Badge.Root>}
        {lead.temperature && <Badge.Root variant="lighter" size="small" color={lead.temperature === "Hot" ? "red" : lead.temperature === "Warm" ? "orange" : "gray"}>{lead.temperature}</Badge.Root>}
      </div>}
      <p className={muted + " line-clamp-2"}>{lead.researchSummary}</p>
    </div>;
  }
  return <p className={muted + " flex flex-wrap items-center gap-x-3 gap-y-0.5"}>
    {lead.outreachEmail && <span className="truncate text-text-strong-950">{lead.outreachEmail}</span>}
    {lead.crmRecordId && <Link className="text-primary-base underline-offset-4 hover:underline" href={`/crm/records/${lead.crmRecordId}`}>CRM</Link>}
    {lead.baserowRowId && <span>Baserow row {lead.baserowRowId}</span>}
    {lead.lastError && lead.syncStatus !== "pending" && <span>{lead.lastError}</span>}
  </p>;
}

function phaseStats(phase: PipelinePhase, view: PipelineView): [string, string][] {
  const p = view.phases;
  switch (phase) {
    case "enrich": return [["Waiting", String(p.enrich.waiting)], ["Enriched", String(p.enrich.done)],
      ["Not on SignalHire", String(p.enrich.noMatch)], ["No email", String(p.enrich.noEmail)]];
    case "verify": return [["Waiting", String(p.verify.waiting)], ["Valid", String(p.verify.valid)],
      ["Invalid (stopped)", String(p.verify.invalid)], ["Failed", String(p.verify.failed)]];
    case "research": return [["Waiting", String(p.research.waiting)], ["Researched", String(p.research.done)],
      ["Research failed", String(p.research.failed)], ["Verified leads", String(p.verify.valid)]];
    case "sync": return [["Waiting", String(p.sync.waiting)], ["Synced", String(p.sync.done)],
      ["Failed", String(p.sync.failed)], ["In the pipeline", String(view.total)]];
  }
}

function emptyText(phase: PipelinePhase, view: PipelineView) {
  if (view.total === 0) return view.stuckUnqueued > 0
    ? "Profiles from earlier runs are not in the pipeline yet. Add them above."
    : "No leads yet. Profiles appear here as the discovery run finds them.";
  return { enrich: "No leads yet.", verify: "No enriched leads yet.", research: "No verified leads yet.", sync: "No researched leads yet." }[phase];
}

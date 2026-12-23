"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { RiArrowLeftLine, RiArrowRightLine } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import * as Textarea from "@/components/alignui/textarea";
import { AiAction, AiBadge, AiPanel } from "@/components/ai/Ai";
import { BuilderAiUnavailable } from "./aiGapContext";
import { InlineError } from "@/components/system/InlineError";
import { toast } from "@/components/system/toast";
import { useDialogs } from "@/components/DialogProvider";
import { cn } from "@/utils/cn";
import type { AiStep, Brief } from "@/lib/outreach/intelligence/types";
import { api, ApiError, BRIEF_FIELDS, type Strategy, type Suggestion } from "./api";
import type { CampaignContext } from "@/lib/outreach/v2/context";
import { CampaignContextFields, ContextSummary, contextError } from "./CampaignContextFields";

type V2Props = { context: CampaignContext; campaignName: string; offerings: string[]; revision: number; dirty: boolean; onStrategy: (next: Strategy) => void };

/** A V2 campaign's context: shown as one line; editing it is a new strategy version (PATCH …/context). */
function ContextPanel({ campaignId, locked, v2 }: { campaignId: string; locked: boolean; v2: V2Props }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(v2.context);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now] = useState(() => new Date());
  const invalid = contextError(draft);

  async function save() {
    setSaving(true); setError(null);
    try {
      const result = await api<{ intelligence: Strategy; retiredDrafts: number }>(`/api/outreach/campaigns/${campaignId}/context`,
        { method: "PATCH", body: { revision: v2.revision, context: draft } });
      v2.onStrategy(result.intelligence);
      setEditing(false);
      toast.success("Context saved", { description: result.retiredDrafts ? `${result.retiredDrafts} unsent drafts will be rewritten for the new context. Approve the strategy again.` : "Approve the strategy again before launch." });
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : "Could not save the context.");
    } finally { setSaving(false); }
  }

  return (
    <section className="rounded-2xl bg-bg-white-0 p-5 ring-1 ring-inset ring-stroke-soft-200 xl:col-span-2">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-title-h6 text-text-strong-950">Campaign context</h2>
          <p className="mt-0.5 text-paragraph-sm text-text-sub-600">What the agents are told about this campaign and when each email is due.</p>
        </div>
        {!locked && !editing && <Button.Root size="small" variant="neutral" mode="stroke" onClick={() => { setDraft(v2.context); setEditing(true); }}>Edit context</Button.Root>}
      </div>
      <div className="mt-3"><ContextSummary context={editing ? draft : v2.context} name={v2.campaignName} now={now} /></div>
      {editing && (
        <div className="mt-4 space-y-4">
          <CampaignContextFields value={draft} onChange={setDraft} offerings={v2.offerings} typeLocked disabled={saving} idPrefix="brief-ctx" />
          {error && <InlineError>{error}</InlineError>}
          {!error && (invalid || v2.dirty) && <p className="text-paragraph-xs text-text-sub-600" role="status">{invalid ?? "Saving your brief first…"}</p>}
          <div className="flex justify-end gap-2">
            <Button.Root size="small" variant="neutral" mode="stroke" disabled={saving} onClick={() => setEditing(false)}>Cancel</Button.Root>
            <Button.Root size="small" disabled={saving || Boolean(invalid) || v2.dirty} onClick={() => void save()}>{saving ? "Saving…" : "Save context"}</Button.Root>
          </div>
        </div>
      )}
    </section>
  );
}

/**
 * The campaign brief, suggested by the Outreach agent the first time you
 * arrive with an audience (ADR-005 §8.3). Every field stays editable; the
 * panel shows what the suggestion was based on.
 */
export function BriefStep({ campaignId, brief, onBrief, onSteps, hasSteps, leadCount, locked, aiReady, nav, v2 }: {
  campaignId: string; brief: Brief; onBrief: (brief: Brief) => void; onSteps: (steps: AiStep[]) => void; hasSteps: boolean;
  leadCount: number; locked: boolean; aiReady: boolean; nav: { back?: () => void; next?: () => void }; v2?: V2Props;
}) {
  const dialogs = useDialogs();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [basis, setBasis] = useState<Suggestion["basis"] | null>(null);
  const started = useRef(false);
  const empty = BRIEF_FIELDS.every((field) => !brief[field.key].trim());

  const suggest = useCallback(async (replaceSequence: boolean) => {
    setWorking(true); setError(null);
    try {
      const complete = BRIEF_FIELDS.every((field) => brief[field.key].trim());
      const result = await api<Suggestion>(`/api/outreach/campaigns/${campaignId}/intelligence`,
        { body: { action: "suggest", instructions: brief.instructions, ...(complete ? { brief } : {}) } });
      onBrief({ ...result.brief, instructions: brief.instructions });
      if (replaceSequence) onSteps(result.steps);
      setBasis(result.basis);
      toast.ai(replaceSequence ? `Brief and ${result.steps.length}-step sequence drafted` : "Brief drafted", { description: "Review and edit anything. It saves automatically." });
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : "The suggestion failed. Try again.");
    } finally { setWorking(false); }
  }, [brief, campaignId, onBrief, onSteps]);

  // Suggest once, automatically, on the first visit with an audience and an empty brief.
  useEffect(() => {
    const key = `agentsdr:brief-suggested:${campaignId}`;
    if (started.current || locked || !aiReady || !empty || !leadCount || sessionStorage.getItem(key)) return;
    started.current = true;
    sessionStorage.setItem(key, "1");
    void suggest(!hasSteps);
  }, [aiReady, campaignId, empty, hasSteps, leadCount, locked, suggest]);

  async function regenerate() {
    const replace = !hasSteps || await dialogs.confirm({ title: "Also redraft the sequence?",
      description: "The suggestion includes sequence steps. Replace your current steps with them, or keep your steps and update only the brief.",
      confirmLabel: "Replace steps too", cancelLabel: "Brief only" });
    await suggest(replace);
  }

  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_300px]">
      {v2 && <ContextPanel campaignId={campaignId} locked={locked} v2={v2} />}
      <section className="rounded-2xl bg-bg-white-0 p-5 ring-1 ring-inset ring-stroke-soft-200" aria-busy={working || undefined}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-title-h6 text-text-strong-950">Campaign brief</h2>
            <p className="mt-0.5 text-paragraph-sm text-text-sub-600">What every email in this campaign is for. The AI only claims what you approve here.</p>
          </div>
          {aiReady && !locked && <AiAction working={working} onClick={() => void regenerate()} disabled={!leadCount}>{empty ? "Suggest brief" : "Regenerate"}</AiAction>}
        </div>
        {!leadCount && <p className="mt-3 rounded-lg bg-bg-weak-50 px-3 py-2 text-paragraph-sm text-text-sub-600">Add people first: the suggestion is based on who you chose.</p>}
        {error && <InlineError className="mt-3" onRetry={() => void suggest(!hasSteps)}>{error}</InlineError>}
        <div className="mt-4 grid gap-4 md:grid-cols-2">
          {BRIEF_FIELDS.map((field) => (
            <div key={field.key} className={cn(working && "animate-pulse")}>
              <label htmlFor={`brief-${field.key}`} className="block text-label-sm text-text-strong-950">{field.label}</label>
              <p className="mb-1.5 text-paragraph-xs text-text-sub-600">{field.hint}</p>
              <Textarea.Root id={`brief-${field.key}`} rows={4} maxLength={1800} disabled={locked || working} value={brief[field.key]}
                hasError={!working && !empty && !brief[field.key].trim()} onChange={(event) => onBrief({ ...brief, [field.key]: event.target.value })} />
            </div>
          ))}
          <div className="md:col-span-2">
            <label htmlFor="brief-instructions" className="block text-label-sm text-text-strong-950">Your instructions to the AI <span className="text-text-soft-400">(optional)</span></label>
            <p className="mb-1.5 text-paragraph-xs text-text-sub-600">Tone, things to avoid, angles to try. Used by every suggestion and email.</p>
            <Textarea.Root id="brief-instructions" rows={3} maxLength={3000} disabled={locked || working} value={brief.instructions}
              onChange={(event) => onBrief({ ...brief, instructions: event.target.value })} />
          </div>
        </div>
      </section>

      <aside className="space-y-3">
        {aiReady ? (
          <AiPanel title="Outreach agent" description="Suggests the brief and the sequence from your audience and approved company profile."
            reasoning={basis ? <>Based on {basis.audienceSummary.total.toLocaleString("en-US")} leads ({basis.sampleLeadIds.length} sampled),
              {basis.profileVersion ? ` company profile v${basis.profileVersion}` : " the approved company profile"}.</> : undefined}>
            {basis ? (
              <div className="space-y-2 text-paragraph-xs text-text-sub-600">
                {basis.audienceSummary.titles.length > 0 && <div><p className="text-label-xs text-text-strong-950">Most common titles</p>
                  <ul className="mt-1 space-y-0.5">{basis.audienceSummary.titles.slice(0, 4).map((item) => <li key={item.value} className="flex justify-between gap-2"><span className="truncate">{item.value}</span><span className="tabular-nums">{item.count}</span></li>)}</ul></div>}
                <p>{basis.audienceSummary.linkedToResearch} of {basis.audienceSummary.total} leads have linked research.</p>
                <AiBadge detail={`Model ${basis.model ?? "unknown"} · agent prompt v${basis.agentPromptVersion ?? "?"}${basis.taskPromptVersion ? ` · task prompt v${basis.taskPromptVersion}` : ""}`} label="Provenance" />
              </div>
            ) : <p className="text-paragraph-xs text-text-sub-600">{working ? "Reading your audience…" : "Edit freely. Regenerate keeps your own instructions."}</p>}
          </AiPanel>
        ) : <BuilderAiUnavailable />}
      </aside>

      <div className="flex justify-between xl:col-span-2">
        <Button.Root variant="neutral" mode="stroke" onClick={nav.back}><Button.Icon as={RiArrowLeftLine} /> Audience</Button.Root>
        <Button.Root onClick={nav.next} disabled={BRIEF_FIELDS.some((field) => !brief[field.key].trim())}>Sequence <Button.Icon as={RiArrowRightLine} /></Button.Root>
      </div>
    </div>
  );
}

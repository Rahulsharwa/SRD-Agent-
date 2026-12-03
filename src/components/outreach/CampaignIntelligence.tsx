"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { buttonClass, inputClass, primaryClass } from "@/components/v2/controls";
import type { AiStep, Brief, CampaignIntelligence as Strategy, PersonalizedDraft } from "@/lib/outreach/intelligence/types";

const emptyBrief: Brief = { objective: "", audience: "", positioning: "", claims: "", instructions: "" };
const emptyStep: AiStep = { objective: "", approach: "", subjectInstructions: "", bodyInstructions: "", cta: "", waitDays: 3, stopConditions: "" };
const briefLabels = { objective: "Campaign objective", audience: "Ideal customer profile", positioning: "Service and positioning",
  claims: "Approved claims and evidence", instructions: "Custom instructions" } as const;
const stepLabels = { objective: "Objective", approach: "Sales approach", subjectInstructions: "Subject instructions",
  bodyInstructions: "Email body instructions", cta: "Call to action", stopConditions: "Stop conditions" } as const;

type LeadOption = { id: string; email: string; firstName: string | null; lastName: string | null; company: string | null };
type Audience = { leads: LeadOption[]; total: number; pageSize: number; page: number };
type Preview = { draft: PersonalizedDraft | null; html: string | null; history: PersonalizedDraft[];
  ready: boolean; eligible: boolean; sent: boolean;
  evidence: { facts: { id: string; text: string }[]; approvedResearch: boolean; sourceRowId?: number } };
type Review = { blockers: string[]; ready: number; total: number; exclusions: Record<string, number>; estimate: number | null;
  usage: { tokens: number; cost: number }; mailboxes: { email: string; dailySendLimit: number; workingHours: { timezone: string } }[] };

async function json<T>(path: string, payload?: object, method = "POST", signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, payload ? { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal } : { signal });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Campaign request failed.");
  return data;
}

export function CampaignIntelligence({ campaignId, initial, initialAudience, canEdit, active, onSaved, onReview, reviewing }: {
  campaignId: string; initial: Strategy | null; initialAudience: Audience; canEdit: boolean; active: boolean;
  onSaved: () => void; onReview: () => void; reviewing: boolean;
}) {
  const [strategy, setStrategy] = useState(initial);
  const [brief, setBrief] = useState(initial?.brief ?? emptyBrief);
  const [steps, setSteps] = useState((initial?.steps ?? []).map((step) => ({ key: crypto.randomUUID(), step })));
  const [mode, setMode] = useState<Strategy["mode"]>(initial?.mode ?? "manual");
  const [audience, setAudience] = useState(initialAudience);
  const [leadId, setLeadId] = useState("");
  const [step, setStep] = useState(1);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [content, setContent] = useState({ subject: "", body: "" });
  const [busy, setBusy] = useState(false);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [review, setReview] = useState<Review | null>(null);
  const [dirty, setDirty] = useState(false);
  const url = `/api/outreach/campaigns/${campaignId}/intelligence`;
  const revision = strategy?.revision ?? 0;

  useEffect(() => {
    if (!leadId || !revision || dirty) return;
    const controller = new AbortController();
    const load = async () => {
      setLoadingPreview(true); setPreview(null);
      try {
        const data = await json<Preview>(`${url}?lead=${encodeURIComponent(leadId)}&step=${step}`, undefined, "GET", controller.signal);
        if (controller.signal.aborted) return;
        setPreview(data);
        setContent({ subject: data.draft?.subject ?? "", body: data.draft?.body ?? "" });
        if (!data.draft && data.eligible && data.ready && !data.sent && canEdit) {
          const generated = await json<Pick<Preview, "draft" | "html">>(url, { action: "generate", leadId, step, part: "all" }, "POST", controller.signal);
          if (controller.signal.aborted) return;
          setPreview({ ...data, ...generated, history: generated.draft ? [generated.draft, ...data.history] : data.history });
          if (generated.draft) setContent({ subject: generated.draft.subject, body: generated.draft.body });
        }
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Preview unavailable.");
      } finally {
        if (!controller.signal.aborted) setLoadingPreview(false);
      }
    };
    void load();
    return () => controller.abort();
  }, [canEdit, dirty, leadId, revision, step, url]);

  async function run(work: () => Promise<void>) {
    setBusy(true); setError(""); setNotice("");
    try { await work(); } catch (cause) { setError(cause instanceof Error ? cause.message : "Campaign request failed."); }
    finally { setBusy(false); }
  }
  function change(index: number, patch: Partial<AiStep>) {
    setDirty(true);
    setSteps((previous) => previous.map((item, position) => position === index ? { ...item, step: { ...item.step, ...patch } } : item));
  }
  function move(index: number, delta: number) {
    setDirty(true);
    setSteps((previous) => {
      const next = [...previous];
      [next[index], next[index + delta]] = [next[index + delta], next[index]];
      return next;
    });
  }
  async function page(offset: number) {
    const data = await json<{ audience: Audience }>(`${url}?page=${audience.page + offset}`);
    setAudience(data.audience); setLeadId(""); setPreview(null);
  }
  async function editDraft(action: "generate" | "edit" | "approveDraft", part?: "all" | "subject" | "body") {
    const result = await json<Pick<Preview, "draft" | "html">>(url, { action, leadId, step,
      ...(action === "generate" ? { part, regenerate: true } : { id: preview?.draft?.id, ...(action === "edit" ? { content } : {}) }) });
    if (result.draft) {
      setContent({ subject: result.draft.subject, body: result.draft.body });
      setPreview((current) => current && ({ ...current, ...result,
        history: [result.draft!, ...current.history.filter((item) => item.id !== result.draft?.id)] }));
    }
    setReview(null);
    setNotice(action === "approveDraft" ? "Email version approved." : "Draft version saved.");
  }

  const locked = active || busy || !canEdit;
  const loadReview = async () => { setReview(await json<Review>(`${url}?review=true`)); };
  return <div className="space-y-4">
    {!reviewing && <>
      <section className="space-y-3 rounded-xl border border-stroke-soft-200 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-label-md">Campaign brief</h2>
          <span>{strategy ? `Version ${strategy.revision} · ${strategy.approvedAt ? "Approved" : "Awaiting approval"}` : "AI personalization is off"}</span>
        </div>
        <fieldset disabled={locked} className="grid gap-2 sm:grid-cols-2">
          {Object.entries(briefLabels).map(([key, label]) => <label key={key}>{label}<textarea className={`${inputClass} min-h-20`}
            value={brief[key as keyof Brief]} onChange={(event) => { setDirty(true); setBrief({ ...brief, [key]: event.target.value }); }} /></label>)}
          <label>Execution mode<select className={inputClass} value={mode} onChange={(event) => { setDirty(true); setMode(event.target.value as Strategy["mode"]); }}>
            <option value="manual">Approve each email</option><option value="automatic">Generate and send after launch</option>
          </select></label>
        </fieldset>
        <button className={buttonClass} disabled={locked} onClick={() => void run(async () => {
          const complete = Object.values(brief).slice(0, 4).every((value) => value.trim());
          const suggestion = await json<{ brief: Brief; steps: AiStep[] }>(url, { action: "suggest", instructions: brief.instructions, ...(complete ? { brief } : {}) });
          setBrief({ ...suggestion.brief, instructions: brief.instructions }); setDirty(true);
          setSteps(suggestion.steps.map((value) => ({ key: crypto.randomUUID(), step: value })));
        })}>Suggest brief and sequence</button>
        {strategy?.history.length ? <details><summary>Strategy version history</summary>
          {strategy.history.map((item) => <div className="py-1" key={item.revision}>Version {item.revision} · {item.brief.objective}
            <button className={buttonClass} disabled={locked} onClick={() => {
              setDirty(true); setBrief(item.brief); setSteps(item.steps.map((value) => ({ key: crypto.randomUUID(), step: value })));
            }}>Use as draft</button></div>)}
        </details> : null}
      </section>
      <section className="space-y-3 rounded-xl border border-stroke-soft-200 p-4">
        <h2 className="text-label-md">Sequence architect</h2>
        {steps.map((item, index) => <details key={item.key} className="rounded-lg border border-stroke-soft-200 p-3">
          <summary className="cursor-pointer">Step {index + 1} · {item.step.objective || "New email"}</summary>
          <fieldset disabled={locked} className="mt-2 grid gap-2 sm:grid-cols-2">
            {Object.entries(stepLabels).map(([key, label]) => <label key={key}>{label}<textarea className={`${inputClass} min-h-16`}
              value={item.step[key as keyof typeof stepLabels]} onChange={(event) => change(index, { [key]: event.target.value })} /></label>)}
            <label>Delay after previous email (days)<input className={inputClass} type="number" min={0} max={60} value={index ? item.step.waitDays : 0}
              disabled={index === 0} onChange={(event) => change(index, { waitDays: Number(event.target.value) })} /></label>
            <div className="flex flex-wrap gap-2">
              <button className={buttonClass} disabled={index === 0} onClick={() => move(index, -1)}>Move up</button>
              <button className={buttonClass} disabled={index === steps.length - 1} onClick={() => move(index, 1)}>Move down</button>
              <button className={buttonClass} onClick={() => { setDirty(true); setSteps(steps.filter((value) => value.key !== item.key)); }}>Delete</button>
            </div>
          </fieldset>
        </details>)}
        <div className="flex flex-wrap gap-2">
          <button className={buttonClass} disabled={locked || steps.length >= 8}
            onClick={() => { setDirty(true); setSteps([...steps, { key: crypto.randomUUID(), step: emptyStep }]); }}>Add step</button>
          <button className={primaryClass} disabled={locked || !dirty || !steps.length} onClick={() => void run(async () => {
            const data = await json<{ intelligence: Strategy }>(url, { action: "save", revision, mode, brief, steps: steps.map((item) => item.step) });
            setStrategy(data.intelligence); setDirty(false); setReview(null); setStep(1); setNotice("Strategy saved. Review this version before approving it."); onSaved();
          })}>Save strategy version</button>
          <button className={buttonClass} disabled={locked || dirty || !strategy || Boolean(strategy.approvedAt)} onClick={() => void run(async () => {
            const data = await json<{ intelligence: Strategy }>(url, { action: "approve", revision });
            setStrategy(data.intelligence); setReview(null); setNotice("Strategy and sequence approved."); onSaved();
          })}>Approve strategy</button>
          <button className={buttonClass} disabled={!strategy || dirty} onClick={onReview}>Review &amp; Launch</button>
        </div>
      </section>
    </>}
    {strategy && !dirty && <section className="space-y-3 rounded-xl border border-stroke-soft-200 p-4">
      <h2 className="text-label-md">Personalized preview</h2>
      <div className="flex flex-wrap items-end gap-2">
        <label>Lead<select className={inputClass} value={leadId} disabled={busy} onChange={(event) => { setLeadId(event.target.value); setError(""); setPreview(null); }}>
          <option value="">Choose a lead</option>{audience.leads.map((item) => <option key={item.id} value={item.id}>{[item.firstName, item.lastName].filter(Boolean).join(" ") || item.email}{item.company ? ` · ${item.company}` : ""}</option>)}
        </select></label>
        <label>Sequence step<select className={inputClass} value={step} disabled={busy} onChange={(event) => { setStep(Number(event.target.value)); setError(""); setPreview(null); }}>
          {strategy.steps.map((item, index) => <option key={index} value={index + 1}>{index + 1} · {item.objective}</option>)}
        </select></label>
        <button className={buttonClass} disabled={busy || audience.page <= 1} onClick={() => void run(() => page(-1))}>Previous leads</button>
        <button className={buttonClass} disabled={busy || audience.page * audience.pageSize >= audience.total} onClick={() => void run(() => page(1))}>Next leads</button>
      </div>
      {leadId && loadingPreview && <p role="status">Loading or generating the personalized email…</p>}
      {leadId && preview && <>
        <div className="grid gap-4 lg:grid-cols-2">
          <aside className="space-y-2 rounded-lg bg-bg-weak-50 p-3">
            <h3 className="text-label-sm">Lead evidence</h3>
            {preview.evidence.sourceRowId && <Link className={buttonClass} href={`/imported-leads/${preview.evidence.sourceRowId}#lead-research`}>Open lead research</Link>}
            <p>{preview.evidence.approvedResearch ? "Approved CRM research" : "Stored contact facts"}</p>
            {preview.evidence.facts.map((fact) => <p className="whitespace-pre-wrap break-words text-paragraph-sm" key={fact.id}><strong>{fact.id}</strong> · {fact.text}</p>)}
          </aside>
          <div className="space-y-2">
            <label className="block">Subject<input className={inputClass} disabled={!canEdit || preview.sent || busy || loadingPreview || !preview.draft} value={content.subject}
              onChange={(event) => setContent({ ...content, subject: event.target.value })} /></label>
            <label className="block">Email body<textarea className={`${inputClass} min-h-40`} disabled={!canEdit || preview.sent || busy || loadingPreview || !preview.draft}
              value={content.body} onChange={(event) => setContent({ ...content, body: event.target.value })} /></label>
            {preview.html && <details><summary>Rendered HTML email</summary><iframe title="Email preview" sandbox="" srcDoc={preview.html} className="min-h-40 w-full rounded-lg border border-stroke-soft-200 bg-white" /></details>}
            {preview.sent && <p>This step has been sent.</p>}
            {!preview.eligible && <p>Check the contact’s email, verification and suppression status.</p>}
            {preview.draft?.approvedAt && <p>Email version approved.</p>}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <button className={buttonClass} disabled={!canEdit || loadingPreview || busy || preview.sent || !preview.eligible || !preview.ready}
            onClick={() => void run(() => editDraft("generate", "all"))}>Regenerate email</button>
          <button className={buttonClass} disabled={!canEdit || loadingPreview || busy || preview.sent || !preview.draft}
            onClick={() => void run(() => editDraft("generate", "subject"))}>Regenerate subject</button>
          <button className={buttonClass} disabled={!canEdit || loadingPreview || busy || preview.sent || !preview.draft}
            onClick={() => void run(() => editDraft("generate", "body"))}>Regenerate body</button>
          <button className={buttonClass} disabled={!canEdit || loadingPreview || busy || preview.sent || !preview.draft}
            onClick={() => void run(() => editDraft("edit"))}>Save edits</button>
          <button className={primaryClass} disabled={!canEdit || loadingPreview || busy || preview.sent || !preview.draft || !strategy.approvedAt
            || preview.draft.subject !== content.subject || preview.draft.body !== content.body}
            onClick={() => void run(() => editDraft("approveDraft"))}>Approve email</button>
          <button className={buttonClass} disabled={!canEdit || busy} onClick={() => void run(async () => {
            const result = await json<{ synced: boolean }>(url, { action: "sync", leadId });
            setNotice(result.synced ? "Baserow campaign history synced." : "This contact has no linked Baserow row.");
          })}>Sync Baserow history</button>
        </div>
        {preview.history.length > 0 && <details><summary>Email version history</summary>
          {preview.history.map((item) => <details className="py-1" key={item.id}><summary>{new Date(item.generatedAt).toLocaleString()} · {item.subject}</summary>
            <p className="whitespace-pre-wrap">{item.body}</p></details>)}
        </details>}
      </>}
    </section>}
    {reviewing && <section className="space-y-3 rounded-xl border border-stroke-soft-200 p-4">
      <h2 className="text-label-md">Review &amp; Launch</h2>
      {strategy && <><p>{strategy.brief.objective}</p><p>{strategy.brief.audience} · {strategy.mode} approval</p>
        <ol className="list-decimal ps-5">{strategy.steps.map((item, index) => <li key={index}>{item.objective} · {item.waitDays} day delay</li>)}</ol></>}
      {review && <>
        <p>{review.ready} of {review.total} pending recipients ready</p>
        <p>Exclusions · {Object.entries(review.exclusions).map(([key, count]) => `${key}: ${count}`).join(" · ")}</p>
        <p>Estimated AI cost {review.estimate === null ? "unavailable" : `$${review.estimate.toFixed(4)} USD`} · Used {review.usage.tokens} tokens · Reported or estimated spend ${review.usage.cost.toFixed(4)} USD</p>
        <ul>{review.mailboxes.map((mailbox) => <li key={mailbox.email}>{mailbox.email} · {mailbox.dailySendLimit}/day · {mailbox.workingHours.timezone}</li>)}</ul>
        {review.blockers.length > 0 && <ul className="list-disc ps-5 text-error-base">{review.blockers.map((item) => <li key={item}>{item}</li>)}</ul>}
      </>}
      <button className={buttonClass} disabled={busy || !strategy} onClick={() => void run(loadReview)}>Validate launch readiness</button>
      <button className={primaryClass} disabled={!canEdit || busy || active || !review || Boolean(review.blockers.length)}
        onClick={() => void run(async () => {
          await json(`/api/outreach/campaigns/${campaignId}`, { status: "active" }, "PATCH");
          setNotice("Campaign launched."); onSaved();
        })}>Launch campaign</button>
    </section>}
    {busy && <p role="status">Working…</p>}{notice && <p role="status">{notice}</p>}
    {error && <p className="text-error-base" role="alert">{error}</p>}
  </div>;
}

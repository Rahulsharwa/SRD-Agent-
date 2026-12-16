"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { RiEditLine, RiErrorWarningLine, RiExternalLinkLine, RiFileList3Line, RiQuestionLine } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import * as Button from "@/components/alignui/button";
import * as Input from "@/components/alignui/input";
import * as Textarea from "@/components/alignui/textarea";
import { AiAction, AiBadge } from "@/components/ai/Ai";
import { InlineError } from "@/components/system/InlineError";
import { useResource } from "@/components/system/useResource";
import { toast } from "@/components/system/toast";
import { cn } from "@/utils/cn";
import { api, ApiError, HOLD_LABEL, type LeadSequence as Sequence, type SequenceEmail } from "./api";

const MAX_AUTOMATIC_ATTEMPTS = 3;

/** What the bottom bar needs to know about the open lead. */
export type LeadSequenceState = { written: boolean; approved: boolean; busy: boolean };

/**
 * One lead and its whole sequence: who they are, the research facts with
 * their sources, then the emails in order with their planned dates. Opening a
 * lead with nothing written starts the writer once; each email can be edited,
 * rewritten with an instruction (the others stay), or explained.
 */
export function LeadSequence({ campaignId, leadId, canEdit, aiReady, onChanged, onState }: {
  campaignId: string; leadId: string; canEdit: boolean; aiReady: boolean; onChanged: () => void; onState: (state: LeadSequenceState) => void;
}) {
  const { data, error, reload, loading } = useResource<Sequence>(`/api/outreach/campaigns/${campaignId}/intelligence?sequence=${leadId}`);
  const [writing, setWriting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const tried = useRef(false);
  const emails = useMemo(() => (data?.lead.id === leadId ? data.emails : []), [data, leadId]);
  const open = emails.filter((email) => !email.sent);
  const generating = writing || emails.some((email) => email.generating);
  const held = emails.find((email) => email.held)?.held ?? null;
  const written = open.length > 0 && open.every((email) => email.draft && email.draft.status !== "preview_only");
  const approved = open.length === 0 || open.every((email) => email.draft?.status === "approved");

  useEffect(() => { onState({ written, approved, busy: generating }); }, [approved, generating, onState, written]);

  async function write() {
    setWriting(true); setFailure(null);
    try {
      await api(`/api/outreach/campaigns/${campaignId}/intelligence`, { body: { action: "generate", leadId, step: open[0]?.step ?? 1, part: "all" } });
    } catch (cause) {
      setFailure(cause instanceof ApiError ? cause.message : "Writing these emails failed.");
    } finally { setWriting(false); reload(); onChanged(); }
  }

  // Opening a lead with nothing written writes it once.
  useEffect(() => {
    if (!data || data.lead.id !== leadId || loading || tried.current) return;
    if (!canEdit || !aiReady || !data.approvedStrategy || !data.eligible || !data.ready || data.researchHeld) return;
    if (open.some((email) => email.draft || email.generating || email.held) || open.length === 0) return;
    if ((open[0]?.failures ?? 0) >= MAX_AUTOMATIC_ATTEMPTS) return;
    // Started outside the effect body, so the writing state is not set during the render pass.
    const timer = setTimeout(() => { tried.current = true; void write(); }, 0);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per opened lead (the ref guards it)
  }, [aiReady, canEdit, data, leadId, loading]);

  // Writing elsewhere (the background job, another tab): check back shortly.
  useEffect(() => {
    if (!emails.some((email) => email.generating) || writing) return;
    const timer = setTimeout(reload, 2500);
    return () => clearTimeout(timer);
  }, [emails, reload, writing]);

  if (error) return <Shell><InlineError onRetry={reload}>{error}</InlineError></Shell>;
  if (!data || data.lead.id !== leadId) return <Shell busy><Skeleton /></Shell>;

  const lastError = failure ?? open.find((email) => email.failures > 0 && !email.draft)?.lastError ?? null;
  return (
    <Shell busy={generating}>
      <header className="flex flex-wrap items-start justify-between gap-2 border-b border-stroke-soft-200 pb-3">
        <div className="min-w-0">
          <h3 className="truncate text-label-md text-text-strong-950">{data.lead.name || data.lead.email}</h3>
          <p className="truncate text-paragraph-xs text-text-sub-600">{[data.lead.title, data.lead.company, data.lead.email].filter(Boolean).join(" · ")}</p>
        </div>
        {data.lead.holdReason && <Badge.Root size="medium" variant="lighter" color="orange">{HOLD_LABEL[data.lead.holdReason]}</Badge.Root>}
      </header>

      {!data.eligible && <Notice tone="warning">This lead can&apos;t be emailed (unsubscribed, suppressed, bounced, no permission or no company), so nothing is written for it.</Notice>}
      {data.preview && data.eligible && <Notice>These emails are a preview: the campaign can&apos;t send yet (sender, verified address or approval missing). They are written again once it can.</Notice>}
      {(held || data.researchHeld) && <Notice tone="warning">Needs review: {held ?? data.researchHeld} Nothing was written. Add research for this lead, then write again.</Notice>}
      {lastError && !generating && (
        <InlineError onRetry={canEdit && aiReady && data.eligible ? () => void write() : undefined}>{lastError}</InlineError>
      )}

      <section aria-label="Research facts" className="rounded-xl bg-bg-weak-50 p-3">
        <h4 className="flex items-center gap-1.5 text-label-xs text-text-strong-950"><RiFileList3Line className="size-3.5" aria-hidden="true" /> Research facts
          <Badge.Root size="medium" variant="lighter" color={data.researchVerified ? "green" : "orange"}>{data.researchVerified ? "Verified" : "Unverified"}</Badge.Root></h4>
        {data.facts.length ? (
          <ul className="mt-2 space-y-1.5">
            {data.facts.map((fact) => (
              <li key={fact.id} className="text-paragraph-xs text-text-sub-600">
                <span className="text-text-strong-950">{fact.text}</span>
                {fact.sources.length > 0 && (
                  <span className="ml-1 inline-flex flex-wrap gap-x-2">
                    {fact.sources.map((source, index) => source.url
                      ? <a key={index} href={source.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 text-primary-base underline-offset-2 hover:underline">
                        {source.label}<RiExternalLinkLine className="size-3" aria-hidden="true" /></a>
                      : <span key={index}>{source.label}</span>)}
                  </span>
                )}
              </li>
            ))}
          </ul>
        ) : <p className="mt-1 text-paragraph-xs text-text-sub-600">No research is linked to this lead yet.</p>}
      </section>

      {generating && !open.some((email) => email.draft) && (
        <div className="space-y-2" role="status" aria-live="polite">
          <AiBadge tone="soft" label="Writing this lead's emails" detail="All five are written together from the saved research" />
          <Skeleton />
        </div>
      )}

      <ol className="space-y-3" aria-label="Emails">
        {emails.map((email) => (
          <EmailCard key={`${email.step}:${email.draft?.id ?? "none"}`} campaignId={campaignId} leadId={leadId} email={email}
            canEdit={canEdit && !email.sent} aiReady={aiReady} disabled={generating}
            onChanged={() => { reload(); onChanged(); }} />
        ))}
      </ol>
    </Shell>
  );
}

function EmailCard({ campaignId, leadId, email, canEdit, aiReady, disabled, onChanged }: {
  campaignId: string; leadId: string; email: SequenceEmail; canEdit: boolean; aiReady: boolean; disabled: boolean; onChanged: () => void;
}) {
  const [mode, setMode] = useState<"view" | "edit" | "rewrite">("view");
  const [subject, setSubject] = useState(email.draft?.subject ?? "");
  const [body, setBody] = useState(email.draft?.body ?? "");
  const [instruction, setInstruction] = useState("");
  const [working, setWorking] = useState(false);
  const draft = email.draft;
  const state = email.sent ? { label: "Sent", color: "gray" as const }
    : email.generating ? { label: "Writing…", color: "purple" as const }
    : !draft ? { label: "Not written", color: "gray" as const }
    : draft.status === "approved" ? { label: "Approved", color: "green" as const }
    : draft.status === "preview_only" ? { label: "Preview", color: "gray" as const }
    : { label: "Needs review", color: "orange" as const };

  async function save() {
    if (!draft) return;
    setWorking(true);
    try {
      await api(`/api/outreach/campaigns/${campaignId}/intelligence`,
        { body: { action: "edit", leadId, step: email.step, id: draft.id, content: { subject: subject.trim(), body: body.trim() } } });
      toast.success(`Email ${email.step} saved`, { description: "Approve the lead's emails again to send this version." });
      setMode("view"); onChanged();
    } catch (cause) {
      toast.error("Could not save", { description: cause instanceof ApiError ? cause.message : undefined });
    } finally { setWorking(false); }
  }
  async function rewrite() {
    setWorking(true);
    try {
      await api(`/api/outreach/campaigns/${campaignId}/intelligence`,
        { body: { action: "generate", leadId, step: email.step, part: "all", regenerate: true, instruction: instruction.trim() || undefined } });
      toast.ai(`Email ${email.step} rewritten`, { description: "The other emails were kept as they are." });
      setMode("view"); setInstruction(""); onChanged();
    } catch (cause) {
      toast.error("Could not rewrite", { description: cause instanceof ApiError ? cause.message : undefined });
    } finally { setWorking(false); }
  }

  const planned = email.plannedAt ? new Date(email.plannedAt).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short", year: "numeric" }) : null;
  return (
    <li className="rounded-xl ring-1 ring-inset ring-stroke-soft-200" aria-busy={working || undefined}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stroke-soft-200 px-3 py-2">
        <p className="text-label-sm text-text-strong-950">Email {email.step}
          <span className="text-paragraph-xs text-text-sub-600"> · {email.angle}{planned ? ` · ${email.sent ? "sent" : "planned"} ${planned}` : " · no date yet (set the event or occasion date)"}</span></p>
        <Badge.Root size="medium" variant="lighter" color={state.color}>{state.label}</Badge.Root>
      </div>
      {draft ? (
        <div className={cn("space-y-2 p-3", working && "animate-pulse")}>
          {mode === "edit" ? (
            <>
              <label className="block text-label-xs text-text-sub-600" htmlFor={`subject-${email.step}`}>Subject</label>
              <Input.Root size="small" hasError={!subject.trim()}><Input.Wrapper>
                <Input.Input id={`subject-${email.step}`} value={subject} maxLength={200} onChange={(event) => setSubject(event.target.value.replace(/[\r\n]/g, " "))} />
              </Input.Wrapper></Input.Root>
              <label className="block text-label-xs text-text-sub-600" htmlFor={`body-${email.step}`}>Body</label>
              <Textarea.Root id={`body-${email.step}`} rows={12} maxLength={6000} hasError={!body.trim()} value={body} onChange={(event) => setBody(event.target.value)} />
              <div className="flex justify-end gap-2">
                <Button.Root size="small" variant="neutral" mode="stroke" onClick={() => { setMode("view"); setSubject(draft.subject); setBody(draft.body); }}>Cancel</Button.Root>
                <Button.Root size="small" disabled={working || !subject.trim() || !body.trim()} onClick={() => void save()}>{working ? "Saving…" : "Save"}</Button.Root>
              </div>
            </>
          ) : (
            <>
              <p className="text-label-sm text-text-strong-950">{draft.subject}</p>
              <p className="whitespace-pre-wrap text-paragraph-sm text-text-strong-950">{draft.body}</p>
            </>
          )}
          {mode === "rewrite" && (
            <div className="space-y-2 rounded-lg bg-bg-weak-50 p-2">
              <label className="block text-label-xs text-text-sub-600" htmlFor={`instruction-${email.step}`}>What should change? The other emails stay as they are.</label>
              <Textarea.Root id={`instruction-${email.step}`} rows={2} maxLength={1000} value={instruction} placeholder="For example: shorter, and lead with the depot opening"
                onChange={(event) => setInstruction(event.target.value)} />
              <div className="flex justify-end gap-2">
                <Button.Root size="small" variant="neutral" mode="stroke" onClick={() => setMode("view")}>Cancel</Button.Root>
                <AiAction size="small" working={working} disabled={working} onClick={() => void rewrite()}>Rewrite email {email.step}</AiAction>
              </div>
            </div>
          )}
          {draft.warnings.length > 0 && <p className="text-paragraph-xs text-warning-dark">{draft.warnings.map((warning) => warning.replace(/^Email \d+: /, "")).join(" ")}</p>}
          <div className="flex flex-wrap items-center gap-1.5">
            {canEdit && mode === "view" && (
              <>
                <Button.Root size="xsmall" variant="neutral" mode="stroke" disabled={disabled || working} onClick={() => setMode("edit")}><Button.Icon as={RiEditLine} /> Edit</Button.Root>
                {aiReady && <AiAction size="xsmall" disabled={disabled || working} onClick={() => setMode("rewrite")}>Rewrite with instruction</AiAction>}
              </>
            )}
            {email.why && (
              <details className="group w-full">
                <summary className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1 py-0.5 text-label-xs text-text-sub-600 outline-none focus-visible:ring-2 focus-visible:ring-primary-base">
                  <RiQuestionLine className="size-3.5" aria-hidden="true" /> Why this email</summary>
                <div className="mt-1 space-y-1 rounded-lg bg-bg-weak-50 p-2 text-paragraph-xs text-text-sub-600">
                  {email.why.whyThisEmail && <p><span className="text-text-strong-950">Why this email: </span>{email.why.whyThisEmail}</p>}
                  {email.why.newValue && <p><span className="text-text-strong-950">New value: </span>{email.why.newValue}</p>}
                  {email.why.approach && <p><span className="text-text-strong-950">Approach: </span>{email.why.approach}</p>}
                  {email.why.techniques.length > 0 && (
                    <ul className="list-disc pl-4">{email.why.techniques.map((technique) => (
                      <li key={technique.id}>{technique.name}{technique.excerpt ? `: “${technique.excerpt}”` : ""}</li>))}</ul>
                  )}
                </div>
              </details>
            )}
          </div>
        </div>
      ) : (
        <p className="p-3 text-paragraph-xs text-text-sub-600">{email.generating ? "Writing…" : "Not written yet."}</p>
      )}
    </li>
  );
}

function Shell({ children, busy }: { children: React.ReactNode; busy?: boolean }) {
  return <section aria-label="Lead's emails" aria-busy={busy || undefined} className="space-y-3 rounded-2xl bg-bg-white-0 p-4 ring-1 ring-inset ring-stroke-soft-200">{children}</section>;
}
function Notice({ children, tone = "info" }: { children: React.ReactNode; tone?: "info" | "warning" }) {
  return (
    <p className={cn("flex items-start gap-2 rounded-lg px-3 py-2 text-paragraph-xs", tone === "warning" ? "bg-warning-lighter text-warning-dark" : "bg-bg-weak-50 text-text-sub-600")}>
      <RiErrorWarningLine className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />{children}
    </p>
  );
}
function Skeleton() {
  return <div className="space-y-3" aria-hidden="true">{[0, 1, 2].map((index) => <div key={index} className="h-32 animate-pulse rounded-xl bg-bg-weak-50" />)}</div>;
}


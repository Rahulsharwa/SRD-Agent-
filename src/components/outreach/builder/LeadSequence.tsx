"use client";

import { useEffect, useMemo, useState } from "react";
import { RiErrorWarningLine, RiExternalLinkLine, RiFileList3Line, RiQuestionLine } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import * as Button from "@/components/alignui/button";
import * as Textarea from "@/components/alignui/textarea";
import { AiAction, AiBadge } from "@/components/ai/Ai";
import { InlineError } from "@/components/system/InlineError";
import { useResource } from "@/components/system/useResource";
import { toast } from "@/components/system/toast";
import { cn } from "@/utils/cn";
import { api, ApiError, HOLD_LABEL, JOB_ACTIVE, type LeadSequence as Sequence, type SequenceEmail } from "./api";
import { useGenerationJob } from "./GenerationJob";

/**
 * One lead's sample sequence on the Preview page: who they are, the research
 * facts with their sources, then the sample emails in order with their planned
 * dates. Nothing is written until a person asks ("Preview this lead", or
 * "Preview selected" in the list); a sample can be rewritten with an
 * instruction or explained, never approved, edited into or sent.
 */
export function LeadSequence({ campaignId, leadId, canEdit, aiReady, onChanged }: {
  campaignId: string; leadId: string; canEdit: boolean; aiReady: boolean; onChanged: () => void;
}) {
  const { data, error, reload } = useResource<Sequence>(`/api/outreach/campaigns/${campaignId}/intelligence?sequence=${leadId}`);
  // The samples are written by the server's preview job, as "Preview selected" does: the click returns at once,
  // and the work finishes and is saved even if this page is closed (one preview job per campaign at a time).
  const { job, start } = useGenerationJob(campaignId, null, () => { reload(); onChanged(); });
  const writing = Boolean(job && JOB_ACTIVE.includes(job.status));
  const emails = useMemo(() => (data?.lead.id === leadId ? data.emails : []), [data, leadId]);
  const open = emails.filter((email) => !email.sent);
  const generating = writing || emails.some((email) => email.generating);
  const held = emails.find((email) => email.held)?.held ?? null;

  const write = () => start({ kind: "preview", selection: { ids: [leadId] } }, "Previewing this lead");

  // Writing elsewhere (the background job, another tab): check back shortly.
  useEffect(() => {
    if (!emails.some((email) => email.generating) || writing) return;
    const timer = setTimeout(reload, 2500);
    return () => clearTimeout(timer);
  }, [emails, reload, writing]);

  if (error) return <Shell><InlineError onRetry={reload}>{error}</InlineError></Shell>;
  if (!data || data.lead.id !== leadId) return <Shell busy><Skeleton /></Shell>;

  const lastError = open.find((email) => email.failures > 0 && !email.draft)?.lastError ?? null;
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
      {data.eligible && <Notice>Samples only: nothing on this page is sent. Each live email is written when it is due{data.mode === "manual" ? " and waits for your approval" : ""}.</Notice>}
      {(held || data.researchHeld) && <Notice tone="warning">Needs review: {held ?? data.researchHeld} Nothing was written. Check this lead&apos;s record, then preview again.</Notice>}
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

      {canEdit && aiReady && data.eligible && data.ready && !generating && !held && !data.researchHeld && open.length > 0 && !open.some((email) => email.draft) && (
        <AiAction onClick={() => void write()}>Preview this lead</AiAction>
      )}

      {generating && !open.some((email) => email.draft) && (
        <div className="space-y-2" role="status" aria-live="polite">
          <AiBadge tone="soft" label="Writing this lead's samples" detail="All five are written together from the saved research" />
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
  const [mode, setMode] = useState<"view" | "rewrite">("view");
  const [instruction, setInstruction] = useState("");
  const [working, setWorking] = useState(false);
  const draft = email.draft;
  const state = email.sent ? { label: "Sent", color: "gray" as const }
    : email.generating ? { label: "Writing…", color: "purple" as const }
    : !draft ? { label: "Not previewed", color: "gray" as const }
    : draft.outdated ? { label: "Outdated sample — preview again", color: "orange" as const }
    : { label: "Sample — not sent", color: "gray" as const };

  async function rewrite() {
    setWorking(true);
    try {
      await api(`/api/outreach/campaigns/${campaignId}/intelligence`,
        { body: { action: "generate", leadId, step: email.step, part: "all", regenerate: true, instruction: instruction.trim() || undefined, purpose: "preview" } });
      toast.ai(`Sample ${email.step} rewritten`, { description: "The other samples were kept as they are." });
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
          <p className="text-label-sm text-text-strong-950">{draft.subject}</p>
          <p className="whitespace-pre-wrap text-paragraph-sm text-text-strong-950">{draft.body}</p>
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
            {canEdit && mode === "view" && aiReady && (
              <AiAction size="xsmall" disabled={disabled || working} onClick={() => setMode("rewrite")}>Rewrite with instruction</AiAction>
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
        <p className="p-3 text-paragraph-xs text-text-sub-600">{email.generating ? "Writing…" : "Not previewed."}</p>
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


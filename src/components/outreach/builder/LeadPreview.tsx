"use client";

import { useEffect, useRef, useState } from "react";
import { RiCheckLine, RiEditLine, RiErrorWarningLine, RiEyeLine, RiFileList3Line, RiHistoryLine, RiSave3Line } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import * as Button from "@/components/alignui/button";
import * as Input from "@/components/alignui/input";
import * as SegmentedControl from "@/components/alignui/segmented-control";
import * as Textarea from "@/components/alignui/textarea";
import { AiAction, AiBadge } from "@/components/ai/Ai";
import { InlineError } from "@/components/system/InlineError";
import { useResource } from "@/components/system/useResource";
import { toast } from "@/components/system/toast";
import { cn } from "@/utils/cn";
import type { DraftRecord } from "@/lib/outreach/intelligence/types";
import { api, ApiError, HOLD_LABEL, previewCache, previewUrl, type LeadPreview as Preview } from "./api";
import { EmailIntelligence } from "./EmailIntelligence";
import { ResearchEvidence } from "./ResearchEvidence";

type Part = "all" | "subject" | "body";
const MAX_AUTOMATIC_ATTEMPTS = 3;

/**
 * One lead's own email for one step (ADR-005 §8.5). Opening a lead loads its
 * draft or, when there is none for the approved strategy, writes it: no
 * template ever stands in. Facts the email relies on are listed with the
 * ones it cites highlighted; unverified research is labelled for review.
 */
export function LeadPreview({ campaignId, leadId, step, cost, canEdit, aiReady, onChanged, initialData }: {
  campaignId: string; leadId: string; step: number; cost: number | null; canEdit: boolean; aiReady: boolean; onChanged: () => void;
  /** Server-rendered preview of the first lead (ADR-006 §9). */
  initialData?: Preview;
}) {
  const url = previewUrl(campaignId, leadId, step);
  // Server data, else this tab's cached copy (shown at once, then refreshed in place).
  const [seed] = useState(() => ({ data: initialData ?? previewCache.get(url), cached: !initialData && previewCache.has(url) }));
  const { data, loading, error, reload } = useResource<Preview>(url, { initialData: seed.data });
  useEffect(() => { if (seed.cached) reload(); }, [reload, seed.cached]);
  useEffect(() => { if (data) previewCache.set(url, data); }, [data, url]);
  const [working, setWorking] = useState<Part | "save" | "approve" | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [view, setView] = useState<"edit" | "email">("edit");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const tried = useRef(new Set<string>());
  const draft = data?.lead.id === leadId ? data.draft : null;
  const dirty = Boolean(draft && (subject !== draft.subject || body !== draft.body));
  const editable = canEdit && Boolean(draft) && !data?.sent && draft?.status !== "sent";

  // The text fields follow the stored draft whenever a different version arrives.
  const [shownId, setShownId] = useState<string | null>(null);
  if ((draft?.id ?? null) !== shownId) { setShownId(draft?.id ?? null); setSubject(draft?.subject ?? ""); setBody(draft?.body ?? ""); }

  async function generate(part: Part, regenerate: boolean) {
    setWorking(part); setFailure(null);
    try {
      await api(`/api/outreach/campaigns/${campaignId}/intelligence`, { body: { action: "generate", leadId, step, part, regenerate } });
      if (regenerate) toast.ai(part === "all" ? "Email rewritten" : `${part === "subject" ? "Subject" : "Body"} rewritten`, { description: "Approve it to send this version." });
      reload(); onChanged();
    } catch (cause) {
      setFailure(cause instanceof ApiError ? cause.message : "Writing this email failed.");
      reload(); onChanged();
    } finally { setWorking(null); }
  }

  // Open a lead: load its draft, or write it once when there is none for the approved strategy.
  useEffect(() => {
    if (!data || data.lead.id !== leadId || loading) return;
    if (data.draft || data.generating || data.sent || !data.approvedStrategy || !data.eligible || !canEdit || !aiReady) return;
    if (data.failures >= MAX_AUTOMATIC_ATTEMPTS) return;
    const key = `${leadId}:${step}`;
    if (tried.current.has(key)) return;
    tried.current.add(key);
    void generate("all", false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- generate is recreated each render; the key guard makes this run once per lead and step
  }, [aiReady, canEdit, data, leadId, loading, step]);

  // Someone else (another tab, the scheduler) is writing it: check back shortly.
  useEffect(() => {
    if (!data?.generating || data.draft || working) return;
    const timer = setTimeout(reload, 2500);
    return () => clearTimeout(timer);
  }, [data, reload, working]);

  async function saveEdits(): Promise<DraftRecord | null> {
    if (!draft) return null;
    setWorking("save");
    try {
      const result = await api<{ draft: DraftRecord }>(`/api/outreach/campaigns/${campaignId}/intelligence`,
        { body: { action: "edit", leadId, step, id: draft.id, content: { subject: subject.trim(), body: body.trim() } } });
      toast.success("Edits saved", { description: "Edited emails need approval again." });
      reload(); onChanged();
      return result.draft;
    } catch (cause) {
      toast.error("Could not save", { description: cause instanceof ApiError ? cause.message : undefined });
      return null;
    } finally { setWorking(null); }
  }
  async function approve() {
    const target = dirty ? await saveEdits() : draft;
    if (!target) return;
    setWorking("approve");
    try {
      await api(`/api/outreach/campaigns/${campaignId}/intelligence`, { body: { action: "approveDraft", leadId, step, id: target.id } });
      toast.success("Email approved");
      reload(); onChanged();
    } catch (cause) {
      toast.error("Could not approve", { description: cause instanceof ApiError ? cause.message : undefined });
    } finally { setWorking(null); }
  }

  if (error) return <Shell><InlineError onRetry={reload}>{error}</InlineError></Shell>;
  if (!data || data.lead.id !== leadId) return <Shell busy><PreviewSkeleton /></Shell>;

  const writing = working === "all" || (data.generating && !draft);
  const cited = new Set(draft?.evidence ?? []);
  const state = data.sent ? "Sent" : !draft ? (writing ? "Writing…" : "Not written") : draft.status === "approved" ? "Approved" : draft.status === "needs_review" ? "Needs review" : "Ready to review";
  const stateColor = data.sent ? "gray" : !draft ? "gray" : draft.status === "approved" ? "green" : draft.status === "needs_review" ? "orange" : "blue";

  return (
    <Shell busy={writing}>
      <header className="flex flex-wrap items-start justify-between gap-2 border-b border-stroke-soft-200 pb-3">
        <div className="min-w-0">
          <h3 className="truncate text-label-md text-text-strong-950">{data.lead.name || data.lead.email}</h3>
          <p className="truncate text-paragraph-xs text-text-sub-600">{[data.lead.title, data.lead.company, data.lead.email].filter(Boolean).join(" · ")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge.Root size="medium" variant="lighter" color={stateColor}>{state}</Badge.Root>
          {data.holdReason && !data.sent && <Badge.Root size="medium" variant="lighter" color="orange">{HOLD_LABEL[data.holdReason]}</Badge.Root>}
        </div>
      </header>

      {!data.approvedStrategy && <Notice>Approve the strategy on the Sequence step to write emails.</Notice>}
      {data.approvedStrategy && !data.eligible && !data.sent && <Notice tone="warning">This lead can&apos;t be emailed (unsubscribed, suppressed, bounced or no permission), so no email is written for it.</Notice>}
      {data.stale && !draft && !writing && <Notice>The strategy or this lead&apos;s research changed since the last version, so it is being rewritten. Earlier approvals no longer apply.</Notice>}
      {!data.evidence.approvedResearch && <Notice tone="warning">This lead&apos;s research isn&apos;t verified. Its email waits for a person to review it, even in automatic mode.</Notice>}
      {(failure || (data.failures > 0 && !draft && !writing)) && (
        <InlineError onRetry={canEdit && aiReady && data.eligible ? () => void generate("all", false) : undefined}>
          {failure ?? `Writing failed ${data.failures} time${data.failures === 1 ? "" : "s"}${data.lastError ? `: ${data.lastError}` : "."}`}
          {data.failures >= MAX_AUTOMATIC_ATTEMPTS && " Automatic retries have stopped; retry when the cause is fixed."}
        </InlineError>
      )}

      {writing && !draft && (
        <div className="space-y-2" role="status" aria-live="polite">
          <AiBadge tone="soft" label="Writing this lead's email" detail="Reading their research and your strategy" />
          <PreviewSkeleton />
        </div>
      )}

      {draft && (
        <SegmentedControl.Root value={view} onValueChange={(value) => setView(value as "edit" | "email")} className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <SegmentedControl.List className="w-auto">
              <SegmentedControl.Trigger value="edit" className="px-3"><RiEditLine className="size-4" aria-hidden="true" /> Text</SegmentedControl.Trigger>
              <SegmentedControl.Trigger value="email" className="px-3"><RiEyeLine className="size-4" aria-hidden="true" /> As sent</SegmentedControl.Trigger>
            </SegmentedControl.List>
            {editable && aiReady && (
              <div className="flex flex-wrap gap-1.5">
                <AiAction size="xsmall" working={working === "subject"} disabled={Boolean(working)} onClick={() => void generate("subject", true)}>Subject</AiAction>
                <AiAction size="xsmall" working={working === "body"} disabled={Boolean(working)} onClick={() => void generate("body", true)}>Body</AiAction>
                <AiAction size="xsmall" working={working === "all"} disabled={Boolean(working)} onClick={() => void generate("all", true)}>Rewrite</AiAction>
              </div>
            )}
          </div>

          <SegmentedControl.Content value={view} className="outline-none">
          {view === "edit" ? (
            <div className={cn("space-y-3", (working === "subject" || working === "body") && "animate-pulse")}>
              <div>
                <label htmlFor="preview-subject" className="mb-1 block text-label-xs text-text-sub-600">Subject</label>
                <Input.Root size="small" hasError={!subject.trim()}>
                  <Input.Wrapper><Input.Input id="preview-subject" value={subject} maxLength={200} readOnly={!editable} onChange={(event) => setSubject(event.target.value.replace(/[\r\n]/g, " "))} /></Input.Wrapper>
                </Input.Root>
              </div>
              <div>
                <label htmlFor="preview-body" className="mb-1 block text-label-xs text-text-sub-600">Body</label>
                <Textarea.Root id="preview-body" rows={12} maxLength={6000} readOnly={!editable} hasError={!body.trim()} value={body} onChange={(event) => setBody(event.target.value)} />
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <p className="text-paragraph-sm text-text-strong-950"><span className="text-text-sub-600">Subject: </span>{draft.subject}</p>
              {/* The rendered email, isolated: no scripts, no same-origin access. */}
              <iframe title={`Email to ${data.lead.name ?? data.lead.email}`} sandbox="" srcDoc={data.html ?? ""} className="h-96 w-full rounded-lg bg-static-white ring-1 ring-inset ring-stroke-soft-200" />
            </div>
          )}
          </SegmentedControl.Content>

          {editable && (
            <div className="flex flex-wrap justify-end gap-2">
              {dirty && <Button.Root size="small" variant="neutral" mode="stroke" onClick={() => { setSubject(draft.subject); setBody(draft.body); }}>Discard</Button.Root>}
              {dirty && <Button.Root size="small" variant="neutral" mode="stroke" disabled={Boolean(working) || !subject.trim() || !body.trim()} onClick={() => void saveEdits()}>
                <Button.Icon as={RiSave3Line} />{working === "save" ? "Saving…" : "Save edits"}</Button.Root>}
              {(draft.status !== "approved" || dirty) && (
                <Button.Root size="small" disabled={Boolean(working) || !subject.trim() || !body.trim()} onClick={() => void approve()}>
                  <Button.Icon as={RiCheckLine} />{working === "approve" ? "Approving…" : dirty ? "Save and approve" : "Approve"}</Button.Root>
              )}
            </div>
          )}

          <AiBadge tone="subtle" label={draft.editedBy ? "AI-written, edited by a person" : "AI-written"}
            detail={[draft.agent === "followUp" || draft.agent === "v2FollowUp" ? "Follow-up agent" : "Outreach agent", draft.model, draft.agentPromptVersion ? `agent prompt v${draft.agentPromptVersion}` : null,
              draft.taskPromptVersion ? `task prompt v${draft.taskPromptVersion}` : null, draft.profileVersion ? `profile v${draft.profileVersion}` : null,
              `strategy v${draft.strategyRevision}`, cost != null ? `$${cost.toFixed(4)}` : null, new Date(draft.generatedAt).toLocaleString()].filter(Boolean).join(" · ")} />
        </SegmentedControl.Root>
      )}

      {draft?.agentOutput && <EmailIntelligence agentOutput={draft.agentOutput} subject={draft.subject} body={draft.body} />}

      <section aria-label="Research used" className="rounded-xl bg-bg-weak-50 p-3">
        <h4 className="flex items-center gap-1.5 text-label-xs text-text-strong-950"><RiFileList3Line className="size-3.5" aria-hidden="true" />
          Research facts {data.evidence.approvedResearch ? <Badge.Root size="medium" variant="lighter" color="green">Verified</Badge.Root> : <Badge.Root size="medium" variant="lighter" color="orange">Unverified</Badge.Root>}</h4>
        {data.evidence.facts.length ? (
          <ul className="mt-2 space-y-1">
            {data.evidence.facts.map((fact) => (
              <li key={fact.id} className={cn("rounded-md px-2 py-1 text-paragraph-xs", cited.has(fact.id) ? "bg-ai-lighter text-text-strong-950 ring-1 ring-inset ring-ai-light" : "text-text-sub-600")}>
                {cited.has(fact.id) && <span className="sr-only">Cited: </span>}{fact.text}
              </li>
            ))}
          </ul>
        ) : <p className="mt-1 text-paragraph-xs text-text-sub-600">No research is linked to this lead, so its email relies on the brief and its public profile only and waits for review.</p>}
        <ResearchEvidence campaignId={campaignId} leadId={leadId} importedRowId={data.evidence.sourceRowId} canEdit={canEdit}
          onChanged={() => { tried.current.clear(); reload(); onChanged(); }} />
      </section>

      {data.history.length > 1 && (
        <details className="group rounded-xl ring-1 ring-inset ring-stroke-soft-200">
          <summary className="flex cursor-pointer items-center gap-1.5 px-3 py-2 text-label-xs text-text-sub-600 outline-none focus-visible:ring-2 focus-visible:ring-primary-base">
            <RiHistoryLine className="size-3.5" aria-hidden="true" /> {data.history.length} versions</summary>
          <ol className="space-y-1 px-3 pb-3">
            {data.history.map((version) => (
              <li key={version.id} className="flex items-center justify-between gap-2 text-paragraph-xs">
                <span className="min-w-0 truncate text-text-strong-950">{version.subject || "—"}</span>
                <span className="shrink-0 text-text-sub-600">{version.status} · v{version.strategyRevision} · {new Date(version.generatedAt).toLocaleDateString()}</span>
              </li>
            ))}
          </ol>
        </details>
      )}
    </Shell>
  );
}

function Shell({ children, busy }: { children: React.ReactNode; busy?: boolean }) {
  return <section aria-label="Email preview" aria-busy={busy || undefined} className="space-y-3 rounded-2xl bg-bg-white-0 p-4 ring-1 ring-inset ring-stroke-soft-200">{children}</section>;
}
function Notice({ children, tone = "info" }: { children: React.ReactNode; tone?: "info" | "warning" }) {
  return (
    <p className={cn("flex items-start gap-2 rounded-lg px-3 py-2 text-paragraph-xs", tone === "warning" ? "bg-warning-lighter text-warning-dark" : "bg-bg-weak-50 text-text-sub-600")}>
      <RiErrorWarningLine className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />{children}
    </p>
  );
}
function PreviewSkeleton() {
  return (
    <div className="space-y-3" aria-hidden="true">
      <div className="h-9 animate-pulse rounded-lg bg-bg-weak-50" />
      <div className="h-64 animate-pulse rounded-lg bg-bg-weak-50" />
    </div>
  );
}

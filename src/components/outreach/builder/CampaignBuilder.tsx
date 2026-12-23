"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { RiCheckLine, RiCloudLine, RiErrorWarningLine, RiLoader4Line, RiLockLine } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import { PageHeader } from "@/components/page/PageHeader";
import { AiUnavailable } from "@/components/ai/Ai";
import { AiGapContext } from "./aiGapContext";
import { aiGap, type BuilderReadiness } from "@/lib/outreach/intelligence/readiness";
import { cn } from "@/utils/cn";
import type { AiStep, Brief } from "@/lib/outreach/intelligence/types";
import { api, ApiError, BRIEF_FIELDS, BUILDER_STEPS, emptyBrief, strategyGaps, type BuilderStepId, type InitialPreview, type Review, type Strategy } from "./api";
import { useDialogs } from "@/components/DialogProvider";
import { toast } from "@/components/system/toast";
import { SetupStep, type BuilderCampaign, type SenderOption } from "./SetupStep";
import { AudienceStep } from "./AudienceStep";
import { BriefStep } from "./BriefStep";
import { SequenceStep } from "./SequenceStep";
import { PreviewStep } from "./PreviewStep";
import { SequencePreviewStep } from "./SequencePreviewStep";
import { ReviewStep } from "./ReviewStep";

export type { BuilderStepId };

export type Readiness = BuilderReadiness;
type SaveState = { kind: "saved" | "saving" | "dirty" | "incomplete" | "error" | "locked"; message?: string };

/**
 * The AI-native campaign builder (ADR-005 §8). One page per campaign
 * (/outreach/campaigns/[id]/build?step=…), so a refresh resumes where you
 * were. The brief and sequence autosave as the working strategy version; the
 * same AI panel sits beside every step.
 */
export function CampaignBuilder({ campaign: initialCampaign, initialStrategy, initialLeadCount, canEdit, readiness, senders, initialStep, initialPreview, offerings = [] }: {
  campaign: BuilderCampaign; initialStrategy: Strategy; initialLeadCount: number; canEdit: boolean; readiness: Readiness;
  senders: SenderOption[]; initialStep: BuilderStepId; initialPreview?: InitialPreview; offerings?: string[];
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [step, setStep] = useState<BuilderStepId>(initialStep);
  const [campaign, setCampaign] = useState(initialCampaign);
  const [strategy, setStrategy] = useState(initialStrategy);
  const [brief, setBrief] = useState<Brief>(initialStrategy.brief ?? emptyBrief);
  const [steps, setSteps] = useState<AiStep[]>(initialStrategy.steps ?? []);
  const [mode, setMode] = useState<Strategy["mode"]>(initialStrategy.mode);
  const [leadCount, setLeadCount] = useState(initialLeadCount);
  // Only the request's own outcome is state; "dirty", "incomplete" and "locked" follow from the working copy.
  const [request, setRequest] = useState<{ kind: "idle" | "saving" | "error"; message?: string }>({ kind: "idle" });
  const locked = !canEdit || campaign.status === "active" || campaign.status === "completed";
  const [savedKey, setSavedKey] = useState(() => JSON.stringify({ brief: initialStrategy.brief, steps: initialStrategy.steps, mode: initialStrategy.mode }));
  const revisionRef = useRef(initialStrategy.revision);

  const go = useCallback((next: BuilderStepId) => {
    setStep(next);
    const query = new URLSearchParams(params.toString());
    query.set("step", next);
    router.replace(`${pathname}?${query.toString()}`, { scroll: false });
    document.getElementById("builder-canvas")?.focus({ preventScroll: true });
  }, [params, pathname, router]);

  // Autosave: 1.2 s after the last change, when the strategy is complete enough to be a version.
  const working = useMemo(() => JSON.stringify({ brief, steps, mode }), [brief, steps, mode]);
  const gaps = useMemo(() => strategyGaps(brief, steps), [brief, steps]);
  const persist = useCallback(async (autosave: boolean) => {
    if (locked) return null;
    const body = JSON.parse(working) as { brief: Brief; steps: AiStep[]; mode: Strategy["mode"] };
    setRequest({ kind: "saving" });
    try {
      const { intelligence } = await api<{ intelligence: Strategy }>(`/api/outreach/campaigns/${campaign.id}/intelligence`,
        { body: { action: "save", revision: revisionRef.current, autosave, ...body } });
      revisionRef.current = intelligence.revision;
      setSavedKey(working);
      setStrategy(intelligence);
      setRequest({ kind: "idle" });
      return intelligence;
    } catch (error) {
      setRequest({ kind: "error", message: error instanceof ApiError ? error.message : "Could not save. Check your connection." });
      return null;
    }
  }, [campaign.id, locked, working]);
  const save: SaveState = locked ? { kind: "locked" }
    : request.kind === "saving" ? { kind: "saving" }
    : working === savedKey ? { kind: "saved" }
    : gaps.length ? { kind: "incomplete", message: `To save, add: ${gaps.slice(0, 3).join(", ")}${gaps.length > 3 ? "…" : ""}` }
    : request.kind === "error" ? { kind: "error", message: request.message }
    : { kind: "dirty" };
  useEffect(() => {
    if (locked || working === savedKey || gaps.length) return;
    const timer = setTimeout(() => void persist(true), 1200);
    return () => clearTimeout(timer);
  }, [gaps, locked, persist, savedKey, working]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (working !== savedKey && !gaps.length) event.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [gaps.length, savedKey, working]);

  const applyStrategy = useCallback((next: Strategy) => {
    revisionRef.current = next.revision;
    setSavedKey(JSON.stringify({ brief: next.brief, steps: next.steps, mode: next.mode }));
    setStrategy(next); setBrief(next.brief); setSteps(next.steps); setMode(next.mode);
  }, []);

  const done: Record<BuilderStepId, boolean> = {
    setup: Boolean(campaign.name.trim()), audience: leadCount > 0, brief: BRIEF_FIELDS.every((field) => brief[field.key].trim()),
    sequence: steps.length > 0 && !gaps.length && working === savedKey, preview: Boolean(strategy.approvedAt), review: campaign.status === "active",
  };
  // What stops this campaign's AI, named with its fix (never "connect a provider" when one is connected).
  const gap = aiGap(readiness);
  const aiReady = gap === null;
  const index = BUILDER_STEPS.findIndex((item) => item.id === step);
  // On narrow screens the step rail scrolls sideways: keep the current step in view.
  useEffect(() => {
    document.querySelector<HTMLElement>('nav[aria-label="Campaign builder steps"] [aria-current="step"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [step]);
  const nav = { back: index > 0 ? () => go(BUILDER_STEPS[index - 1]!.id) : undefined, next: index < BUILDER_STEPS.length - 1 ? () => go(BUILDER_STEPS[index + 1]!.id) : undefined };

  // "Approve and start sending" (V2, once the strategy is approved): the launch checks, then the campaign starts.
  // A blocker opens Review, where each one has a button naming its fix.
  const dialogs = useDialogs();
  const startSending = useCallback(async () => {
    try {
      const review = await api<Review>(`/api/outreach/campaigns/${campaign.id}/intelligence?review=1`);
      if (review.blockers.length || working !== savedKey) {
        toast.info("Fix these before sending starts", { description: working !== savedKey ? "You have unapproved strategy changes." : review.blockers[0] });
        go("review");
        return;
      }
      const ok = await dialogs.confirm({
        title: `Start sending ${campaign.name}?`,
        description: strategy.context
          ? `${review.ready.toLocaleString("en-US")} leads join the campaign. Each email is written when it is due${strategy.mode === "manual" ? " and waits for your approval" : ""}; Preview samples are never sent. Each mailbox sends one email at a time within its hours and daily limit. A reply, unsubscribe or bounce stops that lead.`
          : `${review.ready.toLocaleString("en-US")} approved leads join the send queue. Each mailbox sends one email at a time within its hours and daily limit; follow-ups go out on their planned days. A reply, unsubscribe or bounce stops that lead.`,
        confirmLabel: "Start sending",
      });
      if (!ok) return;
      await api(`/api/outreach/campaigns/${campaign.id}`, { method: "PATCH", body: { status: "active" } });
      setCampaign({ ...campaign, status: "active" });
      toast.success("Sending has started", { description: "Leads you approve from now on join the queue." });
      router.refresh();
    } catch (cause) {
      toast.error("Sending did not start", { description: cause instanceof ApiError ? cause.message : "Check your connection and try again." });
    }
  }, [campaign, dialogs, go, router, savedKey, strategy.context, strategy.mode, working]);

  let content: ReactNode;
  if (step === "setup") content = <SetupStep campaign={campaign} mode={mode} onMode={setMode} senders={senders} canEdit={!locked} onSaved={setCampaign} onNext={nav.next!} />;
  else if (step === "audience") content = <AudienceStep campaignId={campaign.id} canEdit={canEdit && campaign.status !== "completed"} leadCount={leadCount} onLeadCount={setLeadCount} nav={nav} />;
  else if (step === "brief") content = <BriefStep campaignId={campaign.id} brief={brief} onBrief={setBrief} onSteps={setSteps} hasSteps={steps.length > 0}
    leadCount={leadCount} locked={locked} aiReady={aiReady} nav={nav}
    v2={strategy.context ? { context: strategy.context, campaignName: campaign.name, offerings, revision: strategy.revision, dirty: working !== savedKey, onStrategy: applyStrategy } : undefined} />;
  else if (step === "sequence") content = <SequenceStep campaignId={campaign.id} brief={brief} steps={steps} onSteps={setSteps} strategy={strategy} locked={locked}
    dirty={working !== savedKey} gaps={gaps} aiReady={aiReady} followUpReady={!readiness.missingAgents.some((agent) => agent.id === "followUp")} onSaveNow={() => persist(false)} onApproved={applyStrategy} nav={nav} />;
  // V2 campaigns are previewed by lead, all five emails together.
  else if (step === "preview" && strategy.context) content = <SequencePreviewStep campaignId={campaign.id} strategy={strategy} canEdit={canEdit} aiReady={aiReady}
    dirty={working !== savedKey} onGo={go} nav={nav} initial={initialPreview} sending={campaign.status === "active"} onStartSending={startSending} />;
  else if (step === "preview") content = <PreviewStep campaignId={campaign.id} strategy={strategy} canEdit={canEdit} aiReady={aiReady}
    dirty={working !== savedKey} onGo={go} nav={nav} initial={initialPreview} />;
  else content = <ReviewStep campaign={campaign} strategy={strategy} canEdit={canEdit} dirty={working !== savedKey} onGo={go}
    onLaunched={(status: string) => { setCampaign({ ...campaign, status }); router.refresh(); }} />;
  // Every step's AI notice names the same gap (BuilderAiUnavailable).
  content = <AiGapContext.Provider value={{ gap, canManage: canEdit }}>{content}</AiGapContext.Provider>;

  return (
    <div>
      <PageHeader back={{ href: `/outreach/campaigns/${campaign.id}`, label: "Campaign" }} title={campaign.name || "New AI campaign"}
        description="Every lead gets its own researched subject and email. Nothing is sent from a template."
        actions={<SaveIndicator state={save} revision={strategy.revision} approved={Boolean(strategy.approvedAt)} onRetry={() => void persist(true)} />} />
      {gap && <AiUnavailable className="mt-4" canManage={canEdit} gap={gap} />}
      <div className="mt-6 grid grid-cols-1 items-start gap-4 lg:grid-cols-[220px_minmax(0,1fr)] lg:gap-6">
        <nav aria-label="Campaign builder steps" className="lg:sticky lg:top-4">
          {/* Below lg the rail scrolls sideways: faded edges show there is more, and the padding keeps the current step clear of them. */}
          <ol className="-mx-4 flex scroll-px-4 gap-1 overflow-x-auto px-4 pb-1 scroll-fade-x lg:mx-0 lg:flex-col lg:overflow-visible lg:px-0 lg:pb-0 lg:[mask-image:none]">
            {BUILDER_STEPS.map((item, position) => {
              const active = item.id === step;
              return (
                <li key={item.id} className="shrink-0">
                  <button type="button" onClick={() => go(item.id)} aria-current={active ? "step" : undefined}
                    className={cn("flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left outline-none transition-colors duration-(--duration-fast) focus-visible:ring-2 focus-visible:ring-primary-base",
                      active ? "bg-bg-white-0 shadow-regular-xs ring-1 ring-inset ring-stroke-soft-200" : "hover:bg-bg-weak-50")}>
                    <span className={cn("flex size-6 shrink-0 items-center justify-center rounded-full text-label-xs tabular-nums",
                      done[item.id] ? "bg-success-lighter text-success-base" : active ? "bg-primary-base text-static-white" : "bg-bg-weak-50 text-text-sub-600")}>
                      {done[item.id] ? <RiCheckLine className="size-3.5" aria-label="Done" /> : position + 1}
                    </span>
                    <span className="min-w-0">
                      <span className={cn("block whitespace-nowrap text-label-sm", active ? "text-text-strong-950" : "text-text-sub-600")}>{item.label}</span>
                      <span className="hidden text-paragraph-xs text-text-soft-400 lg:block">{item.hint}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
          {locked && canEdit && (
            <p className="mt-3 hidden items-start gap-2 rounded-lg bg-bg-weak-50 px-3 py-2 text-paragraph-xs text-text-sub-600 lg:flex">
              <RiLockLine className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" /> Pause the campaign to change its strategy.
            </p>
          )}
        </nav>
        <div id="builder-canvas" tabIndex={-1} className="min-w-0 outline-none">{content}</div>
      </div>
    </div>
  );
}

function SaveIndicator({ state, revision, approved, onRetry }: { state: SaveState; revision: number; approved: boolean; onRetry: () => void }) {
  const version = revision > 0 ? <Badge.Root color={approved ? "green" : "gray"} variant="lighter" size="medium">v{revision} · {approved ? "Approved" : "Not approved"}</Badge.Root> : null;
  const text = {
    saved: revision > 0 ? "All changes saved" : "Nothing to save yet",
    saving: "Saving…", dirty: "Unsaved changes", incomplete: state.message ?? "Incomplete", error: state.message ?? "Not saved", locked: "Read-only",
  }[state.kind];
  return (
    <div className="flex flex-wrap items-center justify-end gap-2" role="status" aria-live="polite">
      <span className={cn("inline-flex max-w-[22rem] items-center gap-1.5 text-paragraph-xs", state.kind === "error" ? "text-error-base" : "text-text-sub-600")}>
        {state.kind === "saving" ? <RiLoader4Line className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
          : state.kind === "error" ? <RiErrorWarningLine className="size-3.5 shrink-0" aria-hidden="true" />
          : <RiCloudLine className="size-3.5 shrink-0" aria-hidden="true" />}
        <span className="truncate">{text}</span>
        {state.kind === "error" && <button type="button" className="text-label-xs text-primary-base underline" onClick={onRetry}>Retry</button>}
      </span>
      {version}
    </div>
  );
}

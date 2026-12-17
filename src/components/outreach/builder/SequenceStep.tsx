"use client";

import { useState } from "react";
import { V2_STAGES } from "@/lib/outreach/v2/context";
import { stageTimingLabel } from "@/lib/outreach/v2/steps";
import { RiAddLine, RiArrowDownLine, RiArrowLeftLine, RiArrowRightLine, RiArrowUpLine, RiCheckDoubleLine, RiDeleteBinLine, RiMailSendLine, RiTimeLine } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import * as Button from "@/components/alignui/button";
import * as Input from "@/components/alignui/input";
import * as Textarea from "@/components/alignui/textarea";
import { AiAction, AiPanel } from "@/components/ai/Ai";
import { BuilderAiUnavailable } from "./aiGapContext";
import { EmptyState } from "@/components/page/EmptyState";
import { toast } from "@/components/system/toast";
import { useDialogs } from "@/components/DialogProvider";
import { cn } from "@/utils/cn";
import type { AiStep, Brief } from "@/lib/outreach/intelligence/types";
import { api, ApiError, emptyStep, STEP_FIELDS, type Strategy } from "./api";

/**
 * The sequence as a timeline, with the AI instructions of the selected step
 * and "Refine this step" (ADR-005 §8.4). Step 1 is written by the Outreach
 * agent, later steps by the Follow-up agent, for each lead separately.
 */
export function SequenceStep({ campaignId, brief, steps, onSteps, strategy, locked, dirty, gaps, aiReady, followUpReady, onSaveNow, onApproved, nav }: {
  campaignId: string; brief: Brief; steps: AiStep[]; onSteps: (steps: AiStep[]) => void; strategy: Strategy; locked: boolean; dirty: boolean;
  gaps: string[]; aiReady: boolean; followUpReady: boolean; onSaveNow: () => Promise<Strategy | null>; onApproved: (strategy: Strategy) => void;
  nav: { back?: () => void; next?: () => void };
}) {
  const dialogs = useDialogs();
  const [selected, setSelected] = useState(0);
  const [request, setRequest] = useState("");
  const [refining, setRefining] = useState(false);
  const [approving, setApproving] = useState(false);
  const current = steps[Math.min(selected, steps.length - 1)];
  const index = Math.min(selected, steps.length - 1);
  // A V2 campaign has five fixed stages whose timing comes from the campaign context.
  const v2 = strategy.context ?? null;
  const stageName = (position: number) => v2 ? V2_STAGES[position]?.label ?? `Step ${position + 1}` : `Step ${position + 1}`;
  const agentName = (position: number) => v2 ? (position === 0 ? "First-touch agent" : "Follow-up agent") : position === 0 ? "Outreach agent" : "Follow-up agent";

  function change(patch: Partial<AiStep>) { onSteps(steps.map((step, position) => position === index ? { ...step, ...patch } : step)); }
  function move(delta: number) {
    const next = [...steps];
    [next[index], next[index + delta]] = [next[index + delta]!, next[index]!];
    onSteps(next.map((step, position) => ({ ...step, waitDays: position === 0 ? 0 : step.waitDays || 3 })));
    setSelected(index + delta);
  }
  async function remove() {
    if (!await dialogs.confirm({ title: `Delete step ${index + 1}?`, description: "Its instructions are removed from the working version.", confirmLabel: "Delete step", variant: "error" })) return;
    onSteps(steps.filter((_, position) => position !== index).map((step, position) => position === 0 ? { ...step, waitDays: 0 } : step));
    setSelected(Math.max(0, index - 1));
  }
  async function refine() {
    if (!request.trim() || !current) return;
    setRefining(true);
    try {
      const { step } = await api<{ step: AiStep }>(`/api/outreach/campaigns/${campaignId}/intelligence`,
        { body: { action: "refineStep", index, request: request.trim(), brief, steps } });
      onSteps(steps.map((item, position) => position === index ? step : item));
      setRequest("");
      toast.ai(`Step ${index + 1} refined`, { description: "Only this step changed. It saves automatically." });
    } catch (cause) {
      toast.error("Could not refine the step", { description: cause instanceof ApiError ? cause.message : undefined });
    } finally { setRefining(false); }
  }
  async function approve() {
    setApproving(true);
    try {
      const saved = dirty ? await onSaveNow() : strategy;
      if (!saved) return;
      const { intelligence } = await api<{ intelligence: Strategy & { switched?: { moved: number; kept: number } } }>(
        `/api/outreach/campaigns/${campaignId}/intelligence`, { body: { action: "approve", revision: saved.revision } });
      const { switched, ...approved } = intelligence;
      onApproved(approved);
      // Leads mid-sequence keep the version they started on (plan §3.4).
      toast.success(`Strategy v${approved.revision} approved`, { description: switched?.kept
        ? `${switched.moved} lead${switched.moved === 1 ? "" : "s"} not yet emailed use this version. ${switched.kept} mid-sequence keep the version they started on.`
        : "Previews and emails now use this version." });
      nav.next?.();
    } catch (cause) {
      toast.error("Could not approve", { description: cause instanceof ApiError ? cause.message : undefined });
    } finally { setApproving(false); }
  }

  if (!steps.length) {
    return (
      <section className="rounded-2xl bg-bg-white-0 p-5 ring-1 ring-inset ring-stroke-soft-200">
        <EmptyState icon={RiMailSendLine} title="No sequence yet" description="Suggest the brief to draft a sequence, or add the first step yourself."
          action={!locked ? <Button.Root size="small" onClick={() => onSteps([{ ...emptyStep, waitDays: 0 }])}><Button.Icon as={RiAddLine} /> Add first step</Button.Root> : undefined} />
        <div className="mt-4 flex justify-start"><Button.Root variant="neutral" mode="stroke" onClick={nav.back}><Button.Icon as={RiArrowLeftLine} /> Brief</Button.Root></div>
      </section>
    );
  }

  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
        <section aria-label="Sequence steps" className="rounded-2xl bg-bg-white-0 p-3 ring-1 ring-inset ring-stroke-soft-200">
          <ol className="space-y-1">
            {steps.map((step, position) => (
              <li key={position}>
                {v2 ? <p className="flex items-center gap-1.5 py-1 pl-4 text-paragraph-xs text-text-soft-400"><RiTimeLine className="size-3.5" aria-hidden="true" /> {stageTimingLabel(v2, position)}</p>
                  : position > 0 && <p className="flex items-center gap-1.5 py-1 pl-4 text-paragraph-xs text-text-soft-400"><RiTimeLine className="size-3.5" aria-hidden="true" /> wait {step.waitDays} day{step.waitDays === 1 ? "" : "s"}</p>}
                <button type="button" onClick={() => setSelected(position)} aria-current={position === index ? "true" : undefined}
                  className={cn("flex w-full items-start gap-2.5 rounded-xl p-2.5 text-left outline-none transition-colors duration-(--duration-fast) focus-visible:ring-2 focus-visible:ring-primary-base",
                    position === index ? "bg-primary-alpha-10" : "hover:bg-bg-weak-50")}>
                  <span className={cn("flex size-6 shrink-0 items-center justify-center rounded-full text-label-xs", position === index ? "bg-primary-base text-static-white" : "bg-bg-weak-50 text-text-sub-600")}>{position + 1}</span>
                  <span className="min-w-0">
                    <span className="block truncate text-label-sm text-text-strong-950">{step.objective || "Untitled step"}</span>
                    <span className="block text-paragraph-xs text-text-sub-600">{v2 ? `${stageName(position)} · ${agentName(position)}` : agentName(position)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ol>
          {!locked && !v2 && steps.length < 8 && (
            <Button.Root className="mt-2 w-full" size="xsmall" variant="neutral" mode="stroke"
              onClick={() => { onSteps([...steps, { ...emptyStep }]); setSelected(steps.length); }}><Button.Icon as={RiAddLine} /> Add step</Button.Root>
          )}
        </section>

        {current && (
          <section aria-label={`Step ${index + 1} instructions`} className="space-y-4 rounded-2xl bg-bg-white-0 p-5 ring-1 ring-inset ring-stroke-soft-200">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 className="text-title-h6 text-text-strong-950">{stageName(index)}</h2>
                <Badge.Root size="medium" variant="lighter" color="purple">{agentName(index)}</Badge.Root>
              </div>
              {!locked && !v2 && (
                <div className="flex gap-1">
                  <Button.Root size="xxsmall" variant="neutral" mode="ghost" aria-label="Move step up" disabled={index === 0} onClick={() => move(-1)}><Button.Icon as={RiArrowUpLine} /></Button.Root>
                  <Button.Root size="xxsmall" variant="neutral" mode="ghost" aria-label="Move step down" disabled={index === steps.length - 1} onClick={() => move(1)}><Button.Icon as={RiArrowDownLine} /></Button.Root>
                  <Button.Root size="xxsmall" variant="error" mode="ghost" aria-label="Delete step" disabled={steps.length === 1} onClick={() => void remove()}><Button.Icon as={RiDeleteBinLine} /></Button.Root>
                </div>
              )}
            </div>
            {index > 0 && !followUpReady && <p className="rounded-lg bg-warning-lighter px-3 py-2 text-paragraph-sm text-warning-dark">Publish the Follow-up agent prompt in Agent Workflows before launch: it writes this step.</p>}
            <AiPanel title="Instructions for this step" description="The agent turns these into a different email for every lead, using that lead's research.">
              {aiReady && !locked ? (
                <form className="flex flex-col gap-2 sm:flex-row" onSubmit={(event) => { event.preventDefault(); void refine(); }}>
                  <Input.Root size="small" className="flex-1">
                    <Input.Wrapper><Input.Input aria-label="How should this step change?" placeholder="e.g. shorter, lead with their recent hiring" value={request}
                      maxLength={1500} disabled={refining} onChange={(event) => setRequest(event.target.value)} /></Input.Wrapper>
                  </Input.Root>
                  <AiAction type="submit" working={refining} disabled={!request.trim()}>Refine this step</AiAction>
                </form>
              ) : !aiReady ? <BuilderAiUnavailable /> : null}
            </AiPanel>
            <div className={cn("grid gap-4 md:grid-cols-2", refining && "animate-pulse")}>
              {STEP_FIELDS.map((field) => (
                <div key={field.key} className={field.key === "bodyInstructions" ? "md:col-span-2" : undefined}>
                  <label htmlFor={`step-${field.key}`} className="mb-1.5 block text-label-sm text-text-strong-950">{field.label}</label>
                  <Textarea.Root id={`step-${field.key}`} rows={field.rows} maxLength={1800} disabled={locked || refining}
                    hasError={!current[field.key].trim()} value={current[field.key]} onChange={(event) => change({ [field.key]: event.target.value })} />
                </div>
              ))}
              {v2 ? (
                <div>
                  <p className="mb-1.5 text-label-sm text-text-strong-950">When</p>
                  <p className="text-paragraph-sm text-text-sub-600">{stageTimingLabel(v2, index)}. Change it in the campaign context on the Brief step.</p>
                </div>
              ) : <div>
                <label htmlFor="step-wait" className="mb-1.5 block text-label-sm text-text-strong-950">Days after the previous step</label>
                <Input.Root size="small" className="w-28">
                  <Input.Wrapper><Input.Input id="step-wait" type="number" min={0} max={60} disabled={locked || index === 0 || refining}
                    value={index === 0 ? 0 : current.waitDays} onChange={(event) => change({ waitDays: Math.max(0, Math.min(60, Number(event.target.value) || 0)) })} /></Input.Wrapper>
                </Input.Root>
                {index === 0 && <p className="mt-1 text-paragraph-xs text-text-sub-600">The first step sends at launch.</p>}
              </div>}
            </div>
          </section>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-bg-white-0 p-4 ring-1 ring-inset ring-stroke-soft-200">
        <p className="text-paragraph-sm text-text-sub-600">
          {strategy.approvedAt && !dirty ? `Version ${strategy.revision} is approved. Editing creates a new version that needs approval again, and retires existing previews.`
            : gaps.length ? `To approve, complete: ${gaps.join(", ")}.` : "Approve this version to preview and approve emails per lead."}
        </p>
        <div className="flex gap-2">
          <Button.Root variant="neutral" mode="stroke" onClick={nav.back}><Button.Icon as={RiArrowLeftLine} /> Brief</Button.Root>
          {strategy.approvedAt && !dirty
            ? <Button.Root onClick={nav.next}>Preview emails <Button.Icon as={RiArrowRightLine} /></Button.Root>
            : <Button.Root onClick={() => void approve()} disabled={locked || approving || gaps.length > 0}><Button.Icon as={RiCheckDoubleLine} />{approving ? "Approving…" : "Approve strategy"}</Button.Root>}
        </div>
      </div>
    </div>
  );
}

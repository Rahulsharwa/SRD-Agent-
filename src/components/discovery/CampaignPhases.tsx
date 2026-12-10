"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { RiCheckLine } from "@remixicon/react";
import type { PipelinePhase, PipelineView } from "@/lib/discovery/pipeline/types";
import { cn } from "@/utils/cn";
import { PHASES, phaseCount, phaseWaiting, type PhaseKey } from "./phases";
import { PipelinePanel, type PipelineAction } from "./PipelinePanel";

const POLL_MS = 5_000;

/**
 * The five phases of a keyword campaign as one stepper: Find → Enrich →
 * Verify → Research → CRM & Baserow. Phase 1 is the discovery run panel;
 * phases 2-5 share one view of the lead pipeline, polled while it moves.
 */
export function CampaignPhases({ campaignId, initial, found, discovering, canEdit, children }: {
  campaignId: string;
  initial: PipelineView | null;
  /** Profiles phase 1 has found so far (all live runs). */
  found: number;
  discovering: boolean;
  canEdit: boolean;
  /** The phase 1 panel. */
  children: ReactNode;
}) {
  const [phase, setPhase] = useState<PhaseKey>("discover");
  const [view, setView] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const endpoint = `/api/lead-discovery/campaigns/${campaignId}/pipeline`;
  const listPhase: PipelinePhase | "all" = phase === "discover" ? "all" : phase;
  const moving = Boolean(view && !view.paused && (view.active || Object.values(view.phases).some((p) => p.waiting > 0)));

  const load = useCallback(async (target: PipelinePhase | "all", init?: RequestInit) => {
    const response = await fetch(`${endpoint}?phase=${target}`, init);
    const result = await response.json().catch(() => null);
    if (!response.ok) throw new Error(result?.error ?? "Could not load the lead pipeline.");
    setView(result as PipelineView);
  }, [endpoint]);

  useEffect(() => {
    if (!moving && !discovering) return;
    const timer = setInterval(() => void load(listPhase).catch(() => undefined), POLL_MS);
    return () => clearInterval(timer);
  }, [discovering, listPhase, load, moving]);

  function select(key: PhaseKey) {
    setPhase(key);
    void load(key === "discover" ? "all" : key).catch(() => undefined);
  }

  async function act(action: PipelineAction, extra: Record<string, unknown> = {}) {
    setBusy(action + (extra.phase ? ":" + String(extra.phase) : ""));
    setError("");
    try {
      await load(listPhase, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, ...extra }) });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update the lead pipeline.");
    } finally {
      setBusy(null);
    }
  }

  const foundTotal = Math.max(found, (view?.total ?? 0) + (view?.stuckUnqueued ?? 0));
  return <div className="space-y-4">
    <nav aria-label="Campaign phases">
      <ol className="grid grid-cols-5 gap-1 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-1">
        {PHASES.map((item, index) => {
          const count = phaseCount(item.key, view, foundTotal);
          const waiting = phaseWaiting(item.key, view);
          const selected = phase === item.key;
          const off = item.key !== "discover" && view && !view.switches[item.key];
          const active = item.key === "discover" ? discovering : view?.active?.stage === item.key && !view.paused;
          const complete = count.value > 0 && waiting === 0 && !active;
          return <li key={item.key} className="min-w-0">
            <button type="button" onClick={() => select(item.key)} aria-current={selected ? "step" : undefined}
              className={cn("flex w-full min-w-0 flex-col items-center gap-1 rounded-lg px-1 py-2 text-center transition-colors sm:flex-row sm:items-start sm:gap-2.5 sm:px-3 sm:text-left",
                selected ? "bg-bg-weak-50 ring-1 ring-inset ring-stroke-soft-200" : "hover:bg-bg-weak-50")}>
              <span className={cn("flex size-6 shrink-0 items-center justify-center rounded-full text-label-xs tabular-nums",
                active ? "bg-primary-base text-static-white" : complete ? "bg-success-lighter text-success-dark" : selected ? "bg-text-strong-950 text-static-white" : "bg-bg-soft-200 text-text-sub-600")}>
                {complete && !selected ? <RiCheckLine className="size-3.5" aria-hidden /> : index + 1}
              </span>
              <span className="min-w-0">
                <span className={cn("block truncate text-label-xs sm:text-label-sm", selected ? "text-text-strong-950" : "text-text-sub-600")}>
                  <span className="sm:hidden">{item.short}</span><span className="hidden sm:inline">{item.label}</span>
                </span>
                <span className="block truncate text-paragraph-xs tabular-nums text-text-soft-400">
                  {off ? "Off" : <>{count.value}<span className="hidden md:inline"> {count.label}</span></>}
                </span>
              </span>
            </button>
          </li>;
        })}
      </ol>
    </nav>
    {error && <p role="alert" className="rounded-lg bg-error-lighter p-3 text-paragraph-sm text-error-dark">{error}</p>}
    <div hidden={phase !== "discover"}>{children}</div>
    {phase !== "discover" && <PipelinePanel phase={phase} view={view} canEdit={canEdit} busy={busy} onAction={act} />}
  </div>;
}

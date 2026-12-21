"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { RiCloseLine, RiStopCircleLine } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import { toast } from "@/components/system/toast";
import { api, ApiError, JOB_ACTIVE, type GenerationJob } from "./api";

const POLL_MS = 1500;
type StartInput = { steps?: number[]; kind?: "generate" | "research" | "preview"; selection?: { ids: string[] } | { all: true; except: string[]; filter: Record<string, unknown> } };

/**
 * A campaign's server writing job (ADR-006 §8): start, follow and stop it. It keeps running when the tab closes;
 * reopening the builder picks its progress up again. `onProgress` refreshes the list as emails land.
 */
export function useGenerationJob(campaignId: string, initial: GenerationJob | null, onProgress: () => void) {
  const [job, setJob] = useState<GenerationJob | null>(initial);
  const progress = useRef(onProgress);
  useEffect(() => { progress.current = onProgress; }, [onProgress]);
  const active = Boolean(job && JOB_ACTIVE.includes(job.status));
  const jobId = job?.id;

  useEffect(() => {
    if (!active || !jobId) return;
    let stopped = false;
    let seen = -1;
    const timer = setInterval(async () => {
      try {
        const { job: next } = await api<{ job: GenerationJob }>(`/api/outreach/campaigns/${campaignId}/generation-jobs?job=${jobId}`);
        if (stopped) return;
        setJob(next);
        if (next.finished !== seen) { seen = next.finished; progress.current(); }
        if (!JOB_ACTIVE.includes(next.status)) {
          const written = next.counts.done;
          const unit = next.kind === "preview" ? "lead" : "email";
          if (next.status === "cancelled") toast.info(`Stopped after ${written} ${unit}${written === 1 ? "" : "s"}`);
          else if (next.kind === "preview") toast.ai(`${written} lead${written === 1 ? "" : "s"} previewed`, {
            description: next.counts.review ? `${next.counts.review} held for review.` : next.counts.failed ? `${next.counts.failed} failed.` : "Samples only: nothing here is sent." });
          else toast.ai(`${written} email${written === 1 ? "" : "s"} written`, {
            description: next.counts.review ? `${next.counts.review} wait for your review.` : next.counts.failed ? `${next.counts.failed} failed.` : "Review and approve them." });
        }
      } catch { /* the next poll retries */ }
    }, POLL_MS);
    return () => { stopped = true; clearInterval(timer); };
  }, [active, campaignId, jobId]);

  const start = useCallback(async (input: StartInput, label: string) => {
    try {
      const { job: created } = await api<{ job: GenerationJob }>(`/api/outreach/campaigns/${campaignId}/generation-jobs`, {
        body: { action: "start", kind: input.kind ?? "generate", steps: input.steps, selection: input.selection } });
      setJob(created);
      if (!created.total) toast.info("Nothing to write", { description: "Every lead already has a current email for this step." });
      else toast.ai(label, { description: "This runs on the server. You can leave this page." });
    } catch (cause) {
      toast.error("Could not start writing", { description: cause instanceof ApiError ? cause.message : undefined });
    }
  }, [campaignId]);

  const cancel = useCallback(async () => {
    if (!jobId) return;
    try {
      const { job: next } = await api<{ job: GenerationJob }>(`/api/outreach/campaigns/${campaignId}/generation-jobs`, { body: { action: "cancel", jobId } });
      setJob(next);
    } catch (cause) {
      toast.error("Could not stop", { description: cause instanceof ApiError ? cause.message : undefined });
    }
  }, [campaignId, jobId]);

  return { job, start, cancel, dismiss: () => setJob(null) };
}

/** Progress of the job: written, waiting for review, failed, retry time; Stop while it runs. */
export function JobProgress({ job, onCancel, onDismiss }: { job: GenerationJob; onCancel: () => void; onDismiss?: () => void }) {
  const active = JOB_ACTIVE.includes(job.status);
  const { done, review, failed, skipped, pending } = job.counts;
  const label = job.kind === "research" ? "Researching" : job.kind === "preview" ? "Writing samples" : "Writing";
  const percent = job.total ? Math.round((job.finished / job.total) * 100) : 100;
  const summary = [done > 0 && `${done} ${job.kind === "research" ? "researched" : "written"}`, review && `${review} for review`, failed && `${failed} failed`, skipped && `${skipped} skipped`].filter(Boolean).join(" · ");
  return (
    <div className="space-y-1.5 rounded-xl bg-ai-lighter p-3 ring-1 ring-inset ring-ai-light" role="status" aria-live="polite">
      <div className="flex items-center justify-between gap-2 text-paragraph-xs text-text-strong-950">
        <span className="tabular-nums">
          {active ? `${label} ${job.finished.toLocaleString("en-US")} of ${job.total.toLocaleString("en-US")}` : job.status === "cancelled" ? "Stopped"
            // "Finished" only when something was done: a run that wrote nothing says so.
            : done === 0 ? (job.kind === "research" ? "Nothing was researched" : "Nothing was written") : "Finished"}
          {job.status === "cancelling" ? " · stopping…" : ""}
          {summary ? ` · ${summary}` : ""}
          {active && job.retryAt && pending ? ` · retrying from ${new Date(job.retryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}
        </span>
        {active ? (
          <Button.Root size="xxsmall" variant="neutral" mode="ghost" disabled={job.status === "cancelling"} onClick={onCancel}><Button.Icon as={RiStopCircleLine} /> Stop</Button.Root>
        ) : onDismiss && (
          <Button.Root size="xxsmall" variant="neutral" mode="ghost" aria-label="Dismiss" onClick={onDismiss}><Button.Icon as={RiCloseLine} /></Button.Root>
        )}
      </div>
      {active && (
        <div className="h-1.5 overflow-hidden rounded-full bg-bg-white-0" role="progressbar" aria-valuemin={0} aria-valuemax={job.total} aria-valuenow={job.finished}
          aria-label={`${label} emails`}>
          <div className="h-full rounded-full bg-ai-base transition-[width] duration-(--duration-base)" style={{ width: `${percent}%` }} />
        </div>
      )}
      {!active && job.errors.length > 0 && <p className="text-paragraph-xs text-text-sub-600">Latest issue: {job.errors[0]!.error}</p>}
    </div>
  );
}

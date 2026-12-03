"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RiArrowLeftLine, RiArrowRightLine, RiMailCheckLine, RiStopCircleLine } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import * as Button from "@/components/alignui/button";
import * as Select from "@/components/alignui/select";
import * as SegmentedControl from "@/components/alignui/segmented-control";
import { AiAction } from "@/components/ai/Ai";
import { EmptyState } from "@/components/page/EmptyState";
import { DataTable, type DataColumn } from "@/components/system/DataTable";
import { FilterBar } from "@/components/system/FilterBar";
import { BulkAction, BulkActionBar } from "@/components/system/BulkActionBar";
import { InlineError } from "@/components/system/InlineError";
import { useResource } from "@/components/system/useResource";
import { useDebounced } from "@/components/system/useDebounced";
import { toast } from "@/components/system/toast";
import { emptySelection, isSelected, pageState, selectAllMatching, selectedCount, toPayload, type Selection } from "@/components/system/selection";
import { useDialogs } from "@/components/DialogProvider";
import type { BuilderStepId } from "./CampaignBuilder";
import { LeadPreview } from "./LeadPreview";
import { api, ApiError, STATE_COLOR, STATE_LABEL, type BulkResult, type DraftList, type DraftRow, type DraftState, type Strategy } from "./api";

/** At most this many emails are written per click; the server batch job (Phase 4) takes the rest. */
export const GENERATE_CAP = 50;
const CONCURRENCY = 3;
const WRITABLE: DraftState[] = ["missing", "failed"];
const FILTERS: { value: "all" | DraftState; label: string }[] = [
  { value: "all", label: "All states" }, { value: "missing", label: STATE_LABEL.missing }, { value: "ready", label: STATE_LABEL.ready },
  { value: "needs_review", label: STATE_LABEL.needs_review }, { value: "approved", label: STATE_LABEL.approved }, { value: "failed", label: STATE_LABEL.failed },
  { value: "generating", label: STATE_LABEL.generating }, { value: "sent", label: STATE_LABEL.sent },
];
type Run = { total: number; done: number; failed: number };

/**
 * Every lead's own email for a step (ADR-005 §8.5): the list on the left with
 * per-step states and bulk approve / send back, the selected lead's preview
 * on the right. J and K move between leads.
 */
export function PreviewStep({ campaignId, strategy, canEdit, aiReady, dirty, onGo, nav }: {
  campaignId: string; strategy: Strategy; canEdit: boolean; aiReady: boolean; dirty: boolean; onGo: (step: BuilderStepId) => void;
  nav: { back?: () => void; next?: () => void };
}) {
  const dialogs = useDialogs();
  const [step, setStep] = useState(1);
  const [status, setStatus] = useState<"all" | DraftState>("all");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [selection, setSelection] = useState<Selection>(emptySelection);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState<Run | null>(null);
  const abort = useRef<AbortController | null>(null);
  const search = useDebounced(q);
  const approved = Boolean(strategy.approvedAt);
  const query = `step=${step}&status=${status}&q=${encodeURIComponent(search)}&page=${page}`;
  const { data, loading, refreshing, error, reload } = useResource<DraftList>(approved ? `/api/outreach/campaigns/${campaignId}/intelligence?drafts=1&${query}` : null);
  const rows = useMemo(() => data?.rows ?? [], [data]);
  // Until a lead is chosen, the first one in the list is shown.
  const currentId = activeId ?? rows[0]?.leadId ?? null;
  const active = rows.find((row) => row.leadId === currentId) ?? null;

  // Filters reset the selection: an "all matching" selection must mean what is on screen.
  const resetFor = useCallback((change: () => void) => { change(); setPage(1); setSelection(emptySelection); }, []);
  useEffect(() => () => abort.current?.abort(), []);

  // J / K move between leads, outside text fields.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (event.metaKey || event.ctrlKey || event.altKey || target?.closest("input, textarea, select, [contenteditable='true']")) return;
      if (event.key !== "j" && event.key !== "k") return;
      const index = rows.findIndex((row) => row.leadId === currentId);
      const next = rows[Math.max(0, Math.min(rows.length - 1, index + (event.key === "j" ? 1 : -1)))];
      if (next) { event.preventDefault(); setActiveId(next.leadId); }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [currentId, rows]);

  async function bulk(action: "approveDrafts" | "rejectDrafts") {
    const count = selectedCount(selection, data?.total ?? 0);
    if (action === "rejectDrafts" && !await dialogs.confirm({ title: `Send ${count} email${count === 1 ? "" : "s"} back?`,
      description: "Their drafts are retired and written again from the current strategy when opened or before sending.", confirmLabel: "Send back", variant: "error" })) return;
    setBusy(true);
    try {
      const result = await api<BulkResult>(`/api/outreach/campaigns/${campaignId}/leads/bulk`, {
        body: { action, step, selection: selection.all ? { all: true, except: [...selection.except], filter: { step, status, q: search, page: 1 } } : toPayload(selection) } });
      const skipped = result.skipped.map((item) => `${item.count} ${item.reason.toLowerCase()}`).join(", ");
      toast.success(`${result.applied} ${action === "approveDrafts" ? "approved" : "sent back"}`, { description: skipped ? `Skipped: ${skipped}.` : undefined });
      setSelection(emptySelection); reload();
    } catch (cause) {
      toast.error("Could not apply", { description: cause instanceof ApiError ? cause.message : undefined });
    } finally { setBusy(false); }
  }

  /** Writes emails a few at a time from the browser; cancellable, and the server holds one claim per lead and step. */
  async function write(leadIds: string[]) {
    const list = leadIds.slice(0, GENERATE_CAP);
    if (!list.length) { toast.info("Nothing to write", { description: "Every selected lead already has an email for this step." }); return; }
    const controller = new AbortController();
    abort.current = controller;
    const progress: Run = { total: list.length, done: 0, failed: 0 };
    setRun({ ...progress });
    let cursor = 0;
    async function worker() {
      while (cursor < list.length && !controller.signal.aborted) {
        const leadId = list[cursor++]!;
        try {
          await api(`/api/outreach/campaigns/${campaignId}/intelligence`, { body: { action: "generate", leadId, step, part: "all" }, signal: controller.signal });
        } catch {
          if (controller.signal.aborted) return;
          progress.failed += 1;
        }
        progress.done += 1;
        setRun({ ...progress });
      }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    const cancelled = controller.signal.aborted;
    abort.current = null;
    setRun(null); reload();
    const written = progress.done - progress.failed;
    if (cancelled) toast.info(`Stopped after ${written} email${written === 1 ? "" : "s"}`);
    else toast.ai(`${written} email${written === 1 ? "" : "s"} written`, { description: progress.failed ? `${progress.failed} failed and can be retried.` : "Review and approve them." });
  }
  async function writeMissing() {
    try {
      const list = await api<DraftList>(`/api/outreach/campaigns/${campaignId}/intelligence?drafts=1&step=${step}&status=missing&q=${encodeURIComponent(search)}&page=1`);
      await write(list.rows.map((row) => row.leadId));
    } catch (cause) {
      toast.error("Could not list leads to write", { description: cause instanceof ApiError ? cause.message : undefined });
    }
  }
  function writeSelected() {
    const pool = rows.filter((row) => isSelected(selection, row.leadId) && (WRITABLE.includes(row.state) || row.stale));
    void write(pool.map((row) => row.leadId));
  }

  if (!approved) {
    return (
      <section className="rounded-2xl bg-bg-white-0 p-5 ring-1 ring-inset ring-stroke-soft-200">
        <EmptyState icon={RiMailCheckLine} title="Approve the strategy first" description="Emails are written per lead from an approved strategy version, so every preview matches what will send."
          action={<Button.Root size="small" onClick={() => onGo("sequence")}>Go to sequence</Button.Root>} />
      </section>
    );
  }

  const columns: DataColumn<DraftRow>[] = [
    { id: "lead", header: "Lead", cell: (row) => (
      <span className="block min-w-0"><span className="block truncate text-label-sm text-text-strong-950">{row.name || row.email}</span>
        <span className="block truncate text-paragraph-xs text-text-sub-600">{row.company || row.email}</span></span>) },
    { id: "subject", header: "Subject", hideBelow: "lg", className: "max-w-[16rem]", cell: (row) => <span className="block truncate text-paragraph-xs text-text-sub-600">{row.subject || "—"}</span> },
    { id: "state", header: "State", cell: (row) => (
      <span className="flex flex-wrap gap-1">
        <Badge.Root size="medium" variant="lighter" color={STATE_COLOR[row.state]}>{STATE_LABEL[row.state]}</Badge.Root>
        {row.stale && row.state !== "sent" && <Badge.Root size="medium" variant="lighter" color="orange">Outdated</Badge.Root>}
      </span>) },
  ];
  const counts = data?.counts ?? {};
  const count = selectedCount(selection, data?.total ?? 0);
  const stepCount = Math.max(1, strategy.steps.length);

  return (
    <SegmentedControl.Root asChild value={String(step)} onValueChange={(value) => resetFor(() => { setStep(Number(value)); setActiveId(null); })}>
    <div className="space-y-4">
      {dirty && <p className="rounded-lg bg-warning-lighter px-3 py-2 text-paragraph-sm text-warning-dark">You have unapproved strategy changes. Previews use approved version {strategy.revision} until you approve the new one.</p>}
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <section aria-label="Emails per lead" className="min-w-0 space-y-3 rounded-2xl bg-bg-white-0 p-4 ring-1 ring-inset ring-stroke-soft-200">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {stepCount > 1 ? (
              <SegmentedControl.List className="w-auto">
                {Array.from({ length: stepCount }, (_, index) => <SegmentedControl.Trigger key={index} value={String(index + 1)} className="px-3">Step {index + 1}</SegmentedControl.Trigger>)}
              </SegmentedControl.List>
            ) : <h2 className="text-label-md text-text-strong-950">Step 1 emails</h2>}
            {canEdit && aiReady && !run && <AiAction disabled={!counts.missing} onClick={() => void writeMissing()}>
              Write {Math.min(counts.missing ?? 0, GENERATE_CAP) || ""} missing</AiAction>}
          </div>

          <SegmentedControl.Content value={String(step)} className="space-y-3 outline-none">
          <ul className="flex min-h-4 flex-wrap gap-x-3 gap-y-1 text-paragraph-xs tabular-nums text-text-sub-600" aria-label="Email states for this step">
            {(["approved", "ready", "needs_review", "missing", "failed", "sent"] as const).map((key) => counts[key] ? <li key={key}>{counts[key]} {STATE_LABEL[key].toLowerCase()}</li> : null)}
          </ul>

          {run && (
            <div className="space-y-1.5 rounded-xl bg-ai-lighter p-3 ring-1 ring-inset ring-ai-light" role="status" aria-live="polite">
              <div className="flex items-center justify-between gap-2 text-paragraph-xs text-text-strong-950">
                <span>Writing {run.done} of {run.total}{run.failed ? ` · ${run.failed} failed` : ""}</span>
                <Button.Root size="xxsmall" variant="neutral" mode="ghost" onClick={() => abort.current?.abort()}><Button.Icon as={RiStopCircleLine} /> Stop</Button.Root>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-bg-white-0" role="progressbar" aria-valuemin={0} aria-valuemax={run.total} aria-valuenow={run.done} aria-label="Writing emails">
                <div className="h-full rounded-full bg-ai-base transition-[width] duration-(--duration-base)" style={{ width: `${(run.done / run.total) * 100}%` }} />
              </div>
            </div>
          )}

          <FilterBar search={q} onSearch={(value) => resetFor(() => setQ(value))} placeholder="Search leads" active={status !== "all" ? 1 : 0}
            onClear={() => resetFor(() => { setQ(""); setStatus("all"); })}>
            <Select.Root size="small" value={status} onValueChange={(value) => resetFor(() => setStatus(value as "all" | DraftState))}>
              <Select.Trigger className="w-40" aria-label="Filter by state"><Select.Value /></Select.Trigger>
              <Select.Content>{FILTERS.map((item) => <Select.Item key={item.value} value={item.value}>{item.label}</Select.Item>)}</Select.Content>
            </Select.Root>
          </FilterBar>

          {count > 0 && canEdit && (
            <BulkActionBar count={count} total={data?.total ?? 0} allMatching={selection.all} pageFull={pageState(selection, rows.map((row) => row.leadId)) === "all"}
              onSelectAll={() => setSelection(selectAllMatching())} onClear={() => setSelection(emptySelection)} noun="lead">
              <BulkAction disabled={busy || Boolean(run)} onClick={() => void bulk("approveDrafts")}>Approve</BulkAction>
              {aiReady && !selection.all && <BulkAction disabled={busy || Boolean(run)} onClick={writeSelected}>Write</BulkAction>}
              <BulkAction tone="danger" disabled={busy || Boolean(run)} onClick={() => void bulk("rejectDrafts")}>Send back</BulkAction>
            </BulkActionBar>
          )}

          {error ? <InlineError onRetry={reload}>{error}</InlineError> : (
            <DataTable label={`Step ${step} emails`} columns={columns} rows={rows} rowId={(row) => row.leadId} loading={loading} refreshing={refreshing} skeletonRows={12}
              selection={canEdit ? selection : undefined} onSelectionChange={canEdit ? setSelection : undefined} onOpen={(row) => setActiveId(row.leadId)} activeId={currentId}
              empty={<EmptyState icon={RiMailCheckLine} title={search || status !== "all" ? "No lead matches" : "No leads in this campaign"}
                description={search || status !== "all" ? "Change the search or state filter." : "Add people on the Audience step."}
                action={!search && status === "all" ? <Button.Root size="small" onClick={() => onGo("audience")}>Add people</Button.Root> : undefined} />} />
          )}
          {data && data.total > data.pageSize && (
            <div className="flex items-center justify-between gap-2 text-paragraph-xs tabular-nums text-text-sub-600">
              <span>{(page - 1) * data.pageSize + 1}–{Math.min(page * data.pageSize, data.total)} of {data.total.toLocaleString("en-US")}</span>
              <span className="flex gap-2">
                <Button.Root size="xsmall" variant="neutral" mode="stroke" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button.Root>
                <Button.Root size="xsmall" variant="neutral" mode="stroke" disabled={page * data.pageSize >= data.total} onClick={() => setPage(page + 1)}>Next</Button.Root>
              </span>
            </div>
          )}
          <p className="hidden text-paragraph-xs text-text-soft-400 lg:block">J / K: next or previous lead · Space: select · Enter: open</p>
          </SegmentedControl.Content>
        </section>

        <div className="min-w-0 xl:sticky xl:top-4 xl:self-start">
          {currentId ? <LeadPreview key={`${currentId}:${step}`} campaignId={campaignId} leadId={currentId} step={step} cost={active?.cost ?? null}
            canEdit={canEdit} aiReady={aiReady} onChanged={reload} />
            : <section className="rounded-2xl bg-bg-white-0 p-5 ring-1 ring-inset ring-stroke-soft-200"><p className="text-paragraph-sm text-text-sub-600">{loading ? "Loading leads…" : "Choose a lead to preview its email."}</p></section>}
        </div>
      </div>

      <div className="flex justify-between">
        <Button.Root variant="neutral" mode="stroke" onClick={nav.back}><Button.Icon as={RiArrowLeftLine} /> Sequence</Button.Root>
        <Button.Root onClick={nav.next}>Review &amp; launch <Button.Icon as={RiArrowRightLine} /></Button.Root>
      </div>
    </div>
    </SegmentedControl.Root>
  );
}

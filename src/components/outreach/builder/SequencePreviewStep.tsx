"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { RiArrowLeftLine, RiCheckDoubleLine, RiMailCheckLine } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import * as Button from "@/components/alignui/button";
import * as Select from "@/components/alignui/select";
import { AiAction } from "@/components/ai/Ai";
import { EmptyState } from "@/components/page/EmptyState";
import { DataTable, type DataColumn } from "@/components/system/DataTable";
import { FilterBar } from "@/components/system/FilterBar";
import { InlineError } from "@/components/system/InlineError";
import { useResource } from "@/components/system/useResource";
import { useDebounced } from "@/components/system/useDebounced";
import { toast } from "@/components/system/toast";
import { emptySelection, type Selection } from "@/components/system/selection";
import { cn } from "@/utils/cn";
import type { BuilderStepId } from "./CampaignBuilder";
import { LeadSequence } from "./LeadSequence";
import { JobProgress, useGenerationJob } from "./GenerationJob";
import { JOB_ACTIVE, MARK_LABEL, PREVIEW_LIMIT, SEQUENCE_STATUS_COLOR, SEQUENCE_STATUS_LABEL, type InitialPreview, type SequenceList, type SequenceRow,
  type SequenceStatus, type StepMark, type Strategy } from "./api";

const MARK_CLASS: Record<StepMark, string> = {
  missing: "bg-bg-white-0 ring-1 ring-inset ring-stroke-sub-300", generating: "bg-ai-light animate-pulse", sample: "bg-success-base",
  held: "bg-warning-base", failed: "bg-error-base", sent: "bg-faded-base",
};

/**
 * The V2 Preview: sample emails for leads a person chooses (at most
 * PREVIEW_LIMIT at a time), to judge the campaign before it sends. Samples are
 * never sent or approved; once the strategy is approved, "Approve and start
 * sending" starts the campaign, and each live email is written when it is due.
 */
export function SequencePreviewStep({ campaignId, strategy, canEdit, aiReady, dirty, onGo, nav, initial, sending, onStartSending }: {
  campaignId: string; strategy: Strategy; canEdit: boolean; aiReady: boolean; dirty: boolean; onGo: (step: BuilderStepId) => void;
  nav: { back?: () => void; next?: () => void }; initial?: InitialPreview;
  /** The campaign is sending. */
  sending: boolean;
  onStartSending: () => Promise<void>;
}) {
  const [status, setStatus] = useState<"all" | SequenceStatus>("all");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [picked, setPicked] = useState<Selection>(emptySelection);
  const [starting, setStarting] = useState(false);
  // The same launch gate as Review, so this button is never enabled while Review is blocked.
  const { data: gate } = useResource<{ blockers: string[] }>(sending ? null : `/api/outreach/campaigns/${campaignId}/intelligence?review=1`);
  const blockers = gate?.blockers.length ?? 0;
  const search = useDebounced(q);
  const approved = Boolean(strategy.approvedAt);
  const { data, loading, refreshing, error, reload } = useResource<SequenceList>(approved
    ? `/api/outreach/campaigns/${campaignId}/intelligence?sequences=1&status=${status}&q=${encodeURIComponent(search)}&page=${page}` : null);
  const { job, start, cancel, dismiss } = useGenerationJob(campaignId, initial?.jobs.find((item) => item.kind === "preview") ?? null, reload);
  const running = Boolean(job && JOB_ACTIVE.includes(job.status));
  const rows = useMemo(() => data?.rows ?? [], [data]);
  const currentId = activeId ?? rows[0]?.leadId ?? null;
  const index = rows.findIndex((row) => row.leadId === currentId);
  const pickedIds = useMemo(() => (picked.all ? [] : [...picked.ids]), [picked]);
  const onPick = useCallback((next: Selection) => {
    // Explicit leads only, at most PREVIEW_LIMIT: a preview is a sample, not the campaign.
    const ids = next.all ? [] : [...next.ids];
    if (ids.length > PREVIEW_LIMIT) toast.info(`Preview up to ${PREVIEW_LIMIT} leads at a time`);
    setPicked({ all: false, ids: new Set(ids.slice(0, PREVIEW_LIMIT)) });
  }, []);

  // J / K move between leads, outside text fields.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (event.metaKey || event.ctrlKey || event.altKey || target?.closest("input, textarea, select, [contenteditable='true']")) return;
      if (event.key !== "j" && event.key !== "k") return;
      const next = rows[Math.max(0, Math.min(rows.length - 1, index + (event.key === "j" ? 1 : -1)))];
      if (next) { event.preventDefault(); setActiveId(next.leadId); }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [index, rows]);

  async function previewSelected() {
    await start({ kind: "preview", selection: { ids: pickedIds } }, `Writing samples for ${pickedIds.length} lead${pickedIds.length === 1 ? "" : "s"}`);
    setPicked(emptySelection);
  }

  if (!approved) {
    return (
      <section className="rounded-2xl bg-bg-white-0 p-5 ring-1 ring-inset ring-stroke-soft-200">
        <EmptyState icon={RiMailCheckLine} title="Approve the strategy first" description="Samples are written from the approved strategy, the same one each live email is written from when it is due."
          action={<Button.Root size="small" onClick={() => onGo("sequence")}>Go to sequence</Button.Root>} />
      </section>
    );
  }

  const counts = data?.counts ?? {};
  const columns: DataColumn<SequenceRow>[] = [
    { id: "lead", header: "Lead", cell: (row) => (
      <span className="block min-w-0"><span className="block truncate text-label-sm text-text-strong-950">{row.name || row.email}</span>
        <span className="block truncate text-paragraph-xs text-text-sub-600">{row.company || row.email}</span></span>) },
    { id: "emails", header: "Emails", cell: (row) => (
      <span className="flex gap-1" role="img" aria-label={row.marks.map((mark, at) => `Email ${at + 1} ${MARK_LABEL[mark]}`).join(", ")}>
        {row.marks.map((mark, at) => <span key={at} className={cn("size-2.5 rounded-sm", MARK_CLASS[mark])} />)}
      </span>) },
    { id: "status", header: "Status", cell: (row) => <Badge.Root size="medium" variant="lighter" color={SEQUENCE_STATUS_COLOR[row.status]}>{SEQUENCE_STATUS_LABEL[row.status]}</Badge.Root> },
  ];

  return (
    <div className="space-y-4 pb-20">
      {dirty && <p className="rounded-lg bg-warning-lighter px-3 py-2 text-paragraph-sm text-warning-dark">You have unapproved strategy changes. Emails use approved version {strategy.revision} until you approve the new one.</p>}
      <div className="grid gap-4 xl:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)]">
        <section aria-label="Leads" className="min-w-0 space-y-3 rounded-2xl bg-bg-white-0 p-4 ring-1 ring-inset ring-stroke-soft-200">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-label-md text-text-strong-950">Leads</h2>
            {canEdit && aiReady && !running && <AiAction disabled={!pickedIds.length} onClick={() => void previewSelected()}>
              Preview selected{pickedIds.length ? ` (${pickedIds.length})` : ""}</AiAction>}
          </div>
          <p className="text-paragraph-xs text-text-sub-600">Tick up to {PREVIEW_LIMIT} leads to see sample emails. Samples are never sent: each live email is written when it is due{strategy.mode === "manual" ? " and waits for your approval" : ""}.</p>
          <ul className="flex min-h-4 flex-wrap gap-x-3 gap-y-1 text-paragraph-xs tabular-nums text-text-sub-600" aria-label="Leads by status">
            {(["previewed", "not_previewed", "writing", "problem"] as const).map((key) => counts[key] ? <li key={key}>{counts[key]} {SEQUENCE_STATUS_LABEL[key].toLowerCase()}</li> : null)}
          </ul>
          {job && <JobProgress job={job} onCancel={() => void cancel()} onDismiss={dismiss} />}
          <FilterBar search={q} onSearch={(value) => { setQ(value); setPage(1); }} placeholder="Search leads" active={status !== "all" ? 1 : 0}
            onClear={() => { setQ(""); setStatus("all"); setPage(1); }}>
            <Select.Root size="small" value={status} onValueChange={(value) => { setStatus(value as "all" | SequenceStatus); setPage(1); }}>
              <Select.Trigger className="w-40" aria-label="Filter by status"><Select.Value /></Select.Trigger>
              <Select.Content>
                <Select.Item value="all">All leads</Select.Item>
                {(Object.keys(SEQUENCE_STATUS_LABEL) as SequenceStatus[]).map((key) => <Select.Item key={key} value={key}>{SEQUENCE_STATUS_LABEL[key]}</Select.Item>)}
              </Select.Content>
            </Select.Root>
          </FilterBar>
          {error ? <InlineError onRetry={reload}>{error}</InlineError> : (
            <DataTable label="Leads and their emails" columns={columns} rows={rows} rowId={(row) => row.leadId} loading={loading} refreshing={refreshing} skeletonRows={12}
              selection={canEdit && aiReady && !running ? picked : undefined} onSelectionChange={onPick}
              onOpen={(row) => setActiveId(row.leadId)} activeId={currentId}
              empty={<EmptyState icon={RiMailCheckLine} title={search || status !== "all" ? "No lead matches" : "No leads in this campaign"}
                description={search || status !== "all" ? "Change the search or status filter." : "Add people on the Audience step."}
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
          <p className="hidden text-paragraph-xs text-text-soft-400 lg:block">J / K: next or previous lead</p>
        </section>

        <div className="min-w-0">
          {currentId ? <LeadSequence key={currentId} campaignId={campaignId} leadId={currentId} canEdit={canEdit} aiReady={aiReady} onChanged={reload} />
            : <section className="rounded-2xl bg-bg-white-0 p-5 ring-1 ring-inset ring-stroke-soft-200"><p className="text-paragraph-sm text-text-sub-600">{loading ? "Loading leads…" : "Choose a lead to see its emails."}</p></section>}
        </div>
      </div>

      <div className="sticky bottom-0 z-10 -mx-1 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-bg-white-0/95 px-3 py-2.5 shadow-regular-md ring-1 ring-inset ring-stroke-soft-200 backdrop-blur">
        <div className="flex flex-wrap items-center gap-2">
          <Button.Root size="small" variant="neutral" mode="stroke" onClick={nav.back} aria-label="Back to Sequence"><Button.Icon as={RiArrowLeftLine} /><span className="hidden sm:inline">Sequence</span></Button.Root>
          {data && index >= 0 && <span className="hidden text-paragraph-xs tabular-nums text-text-sub-600 sm:inline">Lead {(page - 1) * (data.pageSize) + index + 1} of {data.total.toLocaleString("en-US")}</span>}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button.Root size="small" variant="neutral" mode="ghost" onClick={nav.next}>{blockers ? `Review · ${blockers} to fix` : "Review"}</Button.Root>
          {sending ? (
            <span className="text-paragraph-xs text-text-sub-600">This campaign is sending.</span>
          ) : (
            <Button.Root size="small" disabled={!canEdit || starting || !gate || blockers > 0 || dirty} onClick={() => { setStarting(true); void onStartSending().finally(() => setStarting(false)); }}>
              <Button.Icon as={RiCheckDoubleLine} />{starting ? "Checking…" : <><span className="sm:hidden">Start sending</span><span className="hidden sm:inline">Approve and start sending</span></>}</Button.Root>
          )}
        </div>
      </div>
    </div>
  );
}

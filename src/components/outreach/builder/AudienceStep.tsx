"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { RiArrowLeftLine, RiArrowRightLine, RiTeamLine, RiUserAddLine } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import * as Button from "@/components/alignui/button";
import * as Checkbox from "@/components/alignui/checkbox";
import * as Input from "@/components/alignui/input";
import * as Select from "@/components/alignui/select";
import * as SegmentedControl from "@/components/alignui/segmented-control";
import { EmptyState } from "@/components/page/EmptyState";
import { DataTable, type DataColumn } from "@/components/system/DataTable";
import { FilterBar } from "@/components/system/FilterBar";
import { BulkAction, BulkActionBar } from "@/components/system/BulkActionBar";
import { InlineError } from "@/components/system/InlineError";
import { useResource } from "@/components/system/useResource";
import { useDebounced } from "@/components/system/useDebounced";
import { toast } from "@/components/system/toast";
import { useDialogs } from "@/components/DialogProvider";
import { emptySelection, pageState, selectAllMatching, selectedCount, toPayload, type Selection } from "@/components/system/selection";
import { api, ApiError, HOLD_LABEL, type DraftList, type DraftRow } from "./api";

type Candidate = { id: string; name?: string | null; email?: string | null; company?: string | null; title?: string | null };
type Discovered = { campaigns: { id: string; name: string; paused: boolean; note: string | null; ready: number; waiting: number }[]; waiting: number };
type CandidatePage = { rows: Candidate[]; total: number; pageSize: number; tableRef?: string; saved: { id: string; name: string }[]; discovered?: Discovered | null };
type Filters = { source: "people" | "baserow"; q: string; title: string; company: string; industry: string; country: string; crmCategory: string; discovery: string; discoveryCampaign: string; unassigned: boolean };
const START: Filters = { source: "people", q: "", title: "", company: "", industry: "", country: "", crmCategory: "", discovery: "", discoveryCampaign: "", unassigned: false };

function TextFilter({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return (
    <Input.Root size="small" className="w-36">
      <Input.Wrapper><Input.Input aria-label={label} placeholder={label} value={value} onChange={(event) => onChange(event.target.value)} /></Input.Wrapper>
    </Input.Root>
  );
}

/** Audience: choose people with filters and "select all matching", and see who is already in (ADR-005 §8.2). */
export function AudienceStep({ campaignId, canEdit, leadCount, onLeadCount, nav }: {
  campaignId: string; canEdit: boolean; leadCount: number; onLeadCount: (count: number) => void; nav: { back?: () => void; next?: () => void };
}) {
  const [view, setView] = useState<"add" | "enrolled">(leadCount || !canEdit ? "enrolled" : "add");
  return (
    <SegmentedControl.Root value={view} onValueChange={(value) => setView(value as typeof view)} className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-title-h6 text-text-strong-950">Audience</h2>
          <p className="mt-0.5 text-paragraph-sm text-text-sub-600">
            <span className="tabular-nums">{leadCount.toLocaleString("en-US")}</span> {leadCount === 1 ? "lead" : "leads"} in this campaign. Duplicates, invalid and suppressed contacts are skipped.
          </p>
        </div>
        <SegmentedControl.List className="w-auto">
          <SegmentedControl.Trigger value="enrolled" className="px-3">In campaign</SegmentedControl.Trigger>
          <SegmentedControl.Trigger value="add" className="px-3" disabled={!canEdit}>Add people</SegmentedControl.Trigger>
        </SegmentedControl.List>
      </div>
      <SegmentedControl.Content value="enrolled" className="outline-none">
        <Enrolled campaignId={campaignId} onTotal={onLeadCount} onAdd={canEdit ? () => setView("add") : undefined} />
      </SegmentedControl.Content>
      {canEdit && <SegmentedControl.Content value="add" className="outline-none">
        <AddPeople campaignId={campaignId} onAdded={(added) => { onLeadCount(leadCount + added); }} />
      </SegmentedControl.Content>}
      <div className="flex justify-between">
        <Button.Root variant="neutral" mode="stroke" onClick={nav.back}><Button.Icon as={RiArrowLeftLine} /> Setup</Button.Root>
        <Button.Root onClick={nav.next} disabled={!leadCount}>Write the brief <Button.Icon as={RiArrowRightLine} /></Button.Root>
      </div>
    </SegmentedControl.Root>
  );
}

/**
 * Discovered people join this list only once their email is found and
 * verified; say how many are still waiting and why (a paused pipeline's
 * note, e.g. SignalHire credits), with a link to resume each campaign.
 */
function WaitingNote({ discovered, only }: { discovered: Discovered; only: string }) {
  const campaigns = discovered.campaigns.filter((item) => item.waiting > 0 && (!only || item.id === only));
  const waiting = campaigns.reduce((sum, item) => sum + item.waiting, 0);
  if (!waiting) return null;
  const paused = campaigns.filter((item) => item.paused);
  const reasons = [...new Set(paused.map((item) => item.note).filter(Boolean))];
  return (
    <div role="status" className="rounded-xl bg-warning-lighter px-3 py-2 text-paragraph-xs text-text-strong-950 ring-1 ring-inset ring-warning-light">
      <p>
        <span className="text-label-xs">{waiting.toLocaleString("en-US")} discovered {waiting === 1 ? "person is" : "people are"} waiting for an email</span>
        {paused.length > 0 ? `: ${reasons.join(" ") || "their discovery campaign is paused. Resume it to continue."}` : " (being enriched and verified now)."}
      </p>
      {paused.length > 0 && (
        <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
          {paused.map((item) => <Link key={item.id} href={`/lead-discovery/campaigns/${item.id}`} className="text-label-xs text-primary-base underline-offset-2 hover:underline">
            Resume {item.name} ({item.waiting.toLocaleString("en-US")})</Link>)}
        </p>
      )}
    </div>
  );
}

function AddPeople({ campaignId, onAdded }: { campaignId: string; onAdded: (added: number) => void }) {
  const [filters, setFilters] = useState<Filters>(START);
  const [page, setPage] = useState(1);
  const [selection, setSelection] = useState<Selection>(emptySelection);
  const [busy, setBusy] = useState(false);
  const debounced = useDebounced(filters);
  const query = useMemo(() => {
    const params = new URLSearchParams({ source: debounced.source, q: debounced.q.trim(), page: String(page) });
    if (debounced.source === "people") {
      for (const key of ["title", "company", "industry", "country", "crmCategory", "discovery", "discoveryCampaign"] as const) if (debounced[key].trim()) params.set(key, debounced[key].trim());
      if (debounced.unassigned) params.set("unassigned", "true");
    }
    return params.toString();
  }, [debounced, page]);
  const { data, loading, refreshing, error, reload } = useResource<CandidatePage>(`/api/outreach/campaigns/${campaignId}/people?${query}`);
  const [saved, setSaved] = useState<{ id: string; name: string }[]>([]);
  // Saved searches survive responses that omit them (adjusting state while rendering, not in an effect).
  if (data?.saved.length && data.saved !== saved) setSaved(data.saved);
  const [discovered, setDiscovered] = useState<Discovered | null>(null);
  if (data?.discovered && data.discovered !== discovered) setDiscovered(data.discovered);

  function update(change: Partial<Filters>) { setFilters((current) => ({ ...current, ...change })); setPage(1); setSelection(emptySelection); }
  const rows = (data?.rows ?? []).filter((row) => row.email);
  const total = data?.total ?? 0;
  const count = selectedCount(selection, total);
  const max = filters.source === "baserow" ? 200 : 5000;
  const active = filters.source === "people" ? (["title", "company", "industry", "country", "crmCategory", "discovery", "discoveryCampaign"] as const).filter((key) => filters[key]).length + Number(filters.unassigned) : 0;

  async function add() {
    setBusy(true);
    try {
      const filter = { q: debounced.q.trim(), source: debounced.source, tableRef: debounced.source === "baserow" ? data?.tableRef : undefined,
        ...(debounced.source === "people" ? Object.fromEntries(Object.entries({ title: debounced.title, company: debounced.company, industry: debounced.industry,
          country: debounced.country, crmCategory: debounced.crmCategory, discovery: debounced.discovery, discoveryCampaign: debounced.discoveryCampaign }).filter(([, value]) => value.trim())) : {}),
        ...(debounced.source === "people" && debounced.unassigned ? { unassigned: "true" } : {}) };
      const result = await api<{ added: number; requested: number; skippedDuplicate: number; skippedMissingIdentity: number; skippedSuppressed: number; skippedOtherCampaignType?: number; syncPending?: number }>(
        `/api/outreach/campaigns/${campaignId}/people`, { body: { filter, selection: toPayload(selection) } });
      toast.success(`Added ${result.added.toLocaleString("en-US")} of ${result.requested.toLocaleString("en-US")}`, {
        description: [`${result.skippedDuplicate} already in`, `${result.skippedMissingIdentity} invalid`, `${result.skippedSuppressed} suppressed`,
          result.skippedOtherCampaignType ? `${result.skippedOtherCampaignType} already in another email campaign` : "",
          result.syncPending ? `${result.syncPending} Baserow updates pending` : ""].filter(Boolean).join(" · ") });
      onAdded(result.added);
      setSelection(emptySelection);
      reload();
    } catch (cause) {
      toast.error("Could not add people", { description: cause instanceof ApiError ? cause.message : undefined });
    } finally { setBusy(false); }
  }

  const columns: DataColumn<Candidate>[] = [
    { id: "name", header: "Name", cell: (row) => <span className="block min-w-0"><span className="block truncate text-label-sm">{row.name || row.email}</span>
      <span className="block truncate text-paragraph-xs text-text-sub-600 sm:hidden">{row.company}</span></span> },
    { id: "title", header: "Title", hideBelow: "md", cell: (row) => <span className="text-text-sub-600">{row.title || "—"}</span> },
    { id: "company", header: "Company", hideBelow: "sm", cell: (row) => row.company || "—" },
    { id: "email", header: "Email", hideBelow: "lg", cell: (row) => <span className="text-text-sub-600">{row.email}</span> },
  ];

  return (
    <SegmentedControl.Root asChild value={filters.source} onValueChange={(value) => update({ ...START, source: value as Filters["source"] })}>
    <section className="space-y-3 rounded-2xl bg-bg-white-0 p-4 ring-1 ring-inset ring-stroke-soft-200">
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl.List className="w-auto">
          <SegmentedControl.Trigger value="people" className="px-3">People &amp; CRM</SegmentedControl.Trigger>
          <SegmentedControl.Trigger value="baserow" className="px-3">Imported leads</SegmentedControl.Trigger>
        </SegmentedControl.List>
      </div>
      <SegmentedControl.Content value={filters.source} className="space-y-3 outline-none">
      <FilterBar search={filters.q} onSearch={(q) => update({ q })} placeholder="Search name, email, company" active={active}
        onClear={() => update({ ...START, source: filters.source })}>
        {filters.source === "people" && <>
          <TextFilter label="Title" value={filters.title} onChange={(title) => update({ title })} />
          <TextFilter label="Company" value={filters.company} onChange={(company) => update({ company })} />
          <TextFilter label="Industry" value={filters.industry} onChange={(industry) => update({ industry })} />
          <TextFilter label="Country" value={filters.country} onChange={(country) => update({ country })} />
          <Select.Root size="small" value={filters.crmCategory} onValueChange={(crmCategory) => update({ crmCategory })}>
            <Select.Trigger aria-label="CRM category" className="w-40"><Select.Value placeholder="CRM category" /></Select.Trigger>
            <Select.Content>
              <Select.Item value="">Any category</Select.Item><Select.Item value="interested">Interested</Select.Item>
              <Select.Item value="customer">Customer</Select.Item><Select.Item value="not_interested">Not interested</Select.Item><Select.Item value="other">Other</Select.Item>
            </Select.Content>
          </Select.Root>
          {saved.length > 0 && (
            <Select.Root size="small" value={filters.discovery} onValueChange={(discovery) => update({ discovery })}>
              <Select.Trigger aria-label="Saved Discovery search" className="w-44"><Select.Value placeholder="Saved search" /></Select.Trigger>
              <Select.Content><Select.Item value="">No saved search</Select.Item>{saved.map((item) => <Select.Item key={item.id} value={item.id}>{item.name}</Select.Item>)}</Select.Content>
            </Select.Root>
          )}
          {discovered && discovered.campaigns.length > 0 && (
            <Select.Root size="small" value={filters.discoveryCampaign} onValueChange={(discoveryCampaign) => update({ discoveryCampaign })}>
              <Select.Trigger aria-label="Discovery campaign" className="w-48"><Select.Value placeholder="Discovery campaign" /></Select.Trigger>
              <Select.Content><Select.Item value="">Any discovery campaign</Select.Item>
                {discovered.campaigns.map((item) => <Select.Item key={item.id} value={item.id}>{item.name} ({item.ready.toLocaleString("en-US")})</Select.Item>)}</Select.Content>
            </Select.Root>
          )}
          <label className="inline-flex h-8 items-center gap-2 rounded-lg px-2 text-label-sm text-text-sub-600 hover:bg-bg-weak-50">
            <Checkbox.Root checked={filters.unassigned} onCheckedChange={(checked) => update({ unassigned: checked === true })} /> Not in a campaign
          </label>
        </>}
      </FilterBar>
      {filters.source === "people" && discovered && <WaitingNote discovered={discovered} only={filters.discoveryCampaign} />}
      <p className="text-paragraph-xs text-text-sub-600" aria-live="polite">{loading ? "Loading…" : `${total.toLocaleString("en-US")} matching`}{total > max ? ` · narrow to ${max.toLocaleString("en-US")} or fewer to add them all` : ""}</p>
      {error ? <InlineError onRetry={reload}>{error}</InlineError> : (
        <DataTable label="People to add" columns={columns} rows={rows} rowId={(row) => row.id} selection={selection} onSelectionChange={setSelection}
          loading={loading} refreshing={refreshing} skeletonRows={12}
          empty={<EmptyState icon={RiTeamLine} title={filters.q || active ? "No one matches these filters" : "No contacts with an email yet"}
            description={filters.q || active ? "Clear a filter or search for someone else." : "Import leads or connect Baserow to build an audience."} />} />
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-paragraph-xs tabular-nums text-text-sub-600">Page {page} of {Math.max(1, Math.ceil(total / (data?.pageSize ?? 50)))}</span>
        <div className="flex gap-2">
          <Button.Root size="xsmall" variant="neutral" mode="stroke" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button.Root>
          <Button.Root size="xsmall" variant="neutral" mode="stroke" disabled={page * (data?.pageSize ?? 50) >= total} onClick={() => setPage(page + 1)}>Next</Button.Root>
        </div>
      </div>
      <BulkActionBar className="sticky bottom-3" count={count} total={total} noun="person" allMatching={selection.all}
        pageFull={pageState(selection, rows.map((row) => row.id)) === "all"} onSelectAll={total <= max ? () => setSelection(selectAllMatching()) : undefined}
        onClear={() => setSelection(emptySelection)}>
        <BulkAction onClick={() => void add()} disabled={busy || count > max}><RiUserAddLine className="size-4" aria-hidden="true" />{busy ? "Adding…" : `Add ${count.toLocaleString("en-US")} to campaign`}</BulkAction>
      </BulkActionBar>
      </SegmentedControl.Content>
    </section>
    </SegmentedControl.Root>
  );
}

function Enrolled({ campaignId, onTotal, onAdd }: { campaignId: string; onTotal: (total: number) => void; onAdd?: () => void }) {
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const search = useDebounced(q);
  const { data, loading, refreshing, error, reload } = useResource<DraftList>(`/api/outreach/campaigns/${campaignId}/intelligence?drafts=1&step=1&page=${page}&q=${encodeURIComponent(search)}`);
  useEffect(() => { if (data && !search) onTotal(data.total); }, [data, onTotal, search]);
  const dialogs = useDialogs();
  const [recording, setRecording] = useState(false);
  /** One permission statement for every lead here without one (launch needs it; emailit/campaign.ts recordCampaignConsent). */
  async function recordPermission() {
    const evidence = await dialogs.prompt({
      title: "Record permission to email these leads",
      description: "Say where their permission came from and when, e.g. \"Registered for IMTEX 2026 and opted in to exhibitor emails, Jan 2026\". It is saved on every lead in this campaign that has no permission recorded yet; leads that already have one keep theirs.",
      label: "Where the permission came from", confirmLabel: "Record permission",
    });
    if (evidence === null) return;
    setRecording(true);
    try {
      const result = await api<{ recorded: number }>(`/api/outreach/campaigns/${campaignId}/emailit`, { method: "PUT", body: { action: "consent-all", evidence } });
      toast.success(result.recorded ? `Permission recorded for ${result.recorded.toLocaleString("en-US")} lead${result.recorded === 1 ? "" : "s"}` : "Every lead already had permission recorded");
      reload();
    } catch (error) {
      toast.error("Could not record permission", { description: error instanceof ApiError ? error.message : undefined });
    } finally { setRecording(false); }
  }
  const columns: DataColumn<DraftRow>[] = [
    { id: "name", header: "Name", cell: (row) => <span className="block truncate text-label-sm">{row.name || row.email}</span> },
    { id: "title", header: "Title", hideBelow: "md", cell: (row) => <span className="text-text-sub-600">{row.title || "—"}</span> },
    { id: "company", header: "Company", hideBelow: "sm", cell: (row) => row.company || "—" },
    { id: "status", header: "Status", cell: (row) => row.holdReason
      ? <Badge.Root size="medium" variant="lighter" color={row.holdReason === "needs_review" || row.holdReason === "not_eligible" ? "orange" : "gray"}>{HOLD_LABEL[row.holdReason]}</Badge.Root>
      : <span className="text-paragraph-xs text-text-sub-600">{row.currentStep ? `${row.currentStep} sent` : "Not contacted"}</span> },
  ];
  return (
    <section className="space-y-3 rounded-2xl bg-bg-white-0 p-4 ring-1 ring-inset ring-stroke-soft-200">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1"><FilterBar search={q} onSearch={(value) => { setQ(value); setPage(1); }} placeholder="Search leads in this campaign" /></div>
        {Boolean(data?.total) && <Button.Root size="small" variant="neutral" mode="stroke" disabled={recording} onClick={() => void recordPermission()}>{recording ? "Recording…" : "Record permission"}</Button.Root>}
      </div>
      {error ? <InlineError onRetry={reload}>{error}</InlineError> : (
        <DataTable label="Leads in this campaign" columns={columns} rows={data?.rows ?? []} rowId={(row) => row.leadId} loading={loading} refreshing={refreshing} skeletonRows={12}
          empty={<EmptyState icon={RiTeamLine} title={q ? "No lead matches" : "No leads yet"} description={q ? "Try another name or company." : "Add people to start personalizing."}
            action={onAdd && !q ? <Button.Root size="small" onClick={onAdd}>Add people</Button.Root> : undefined} />} />
      )}
      {data && data.total > data.pageSize && (
        <div className="flex justify-end gap-2">
          <Button.Root size="xsmall" variant="neutral" mode="stroke" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button.Root>
          <Button.Root size="xsmall" variant="neutral" mode="stroke" disabled={page * data.pageSize >= data.total} onClick={() => setPage(page + 1)}>Next</Button.Root>
        </div>
      )}
    </section>
  );
}

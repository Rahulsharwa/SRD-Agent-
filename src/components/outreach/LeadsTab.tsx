"use client";

import { useDialogs } from "@/components/DialogProvider";

import { useCallback, useEffect, useRef, useState } from "react";
import { RiAddLine, RiGroupLine, RiUploadCloud2Line } from "@remixicon/react";

import * as Avatar from "@/components/alignui/avatar";
import * as Badge from "@/components/alignui/badge";
import * as Button from "@/components/alignui/button";
import * as Select from "@/components/alignui/select";
import { EmptyState } from "@/components/page/EmptyState";
import { DataTable, type DataColumn } from "@/components/system/DataTable";
import { FilterBar } from "@/components/system/FilterBar";
import { BulkAction, BulkActionBar } from "@/components/system/BulkActionBar";
import { emptySelection, isSelected, pageState, selectedCount, type Selection } from "@/components/system/selection";
import { useDebounced } from "@/components/system/useDebounced";
import { toast } from "@/components/system/toast";
import ImportCampaignLeadsModal from "./ImportCampaignLeadsModal";
import AddPeopleToCampaignModal from "@/components/leads/AddPeopleToCampaignModal";
import LeadActivityPanel from "./LeadActivityPanel";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { CHANNEL_META } from "@/components/analytics/theme";
import type { OutreachLeadStatus } from "@/lib/outreach/schema";
import type { LeadPage } from "@/lib/outreach/campaigns";

type Lead = LeadPage["leads"][number];

const STATUS_COLOR: Record<OutreachLeadStatus, React.ComponentProps<typeof Badge.Root>["color"]> = {
  pending: "gray",
  initial_sent: "blue",
  in_follow_up: "blue",
  reply_processing: "yellow",
  sequence_completed: "purple",
  reply_received: "green",
  bounced: "red",
  suppressed: "orange",
  failed: "red",
};
const STATUS_LABEL: Record<OutreachLeadStatus, string> = {
  pending: "Pending",
  initial_sent: "In sequence",
  in_follow_up: "In sequence",
  reply_processing: "Processing reply",
  sequence_completed: "Completed",
  reply_received: "Replied",
  bounced: "Bounced",
  suppressed: "Suppressed",
  failed: "Failed to send",
};

const FILTERS: { id: string; label: string }[] = [
  { id: "all", label: "All" },
  { id: "pending", label: "Pending" },
  { id: "in_sequence", label: "In sequence" },
  { id: "replied", label: "Replied" },
  { id: "completed", label: "Completed" },
  { id: "bounced", label: "Bounced" },
  { id: "suppressed", label: "Suppressed" },
  { id: "failed", label: "Failed" },
];

/** Avatar tint is derived from the email so a lead keeps the same colour. */
const AVATAR_COLORS = ["blue", "purple", "sky", "yellow", "red", "gray"] as const;
function avatarColor(seed: string) {
  let n = 0;
  for (let i = 0; i < seed.length; i++) n = (n + seed.charCodeAt(i)) % AVATAR_COLORS.length;
  return AVATAR_COLORS[n];
}

function initials(email: string, firstName: string | null, lastName: string | null) {
  const first = firstName?.trim()?.[0];
  const last = lastName?.trim()?.[0];
  if (first && last) return `${first}${last}`;
  if (first) return first;
  return email.slice(0, 2);
}

/** Strips merge tokens and collapses whitespace for the one-line preview. */
function snippet(text: string | null, max = 60): string {
  if (!text) return "—";
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function nextSend(date: Date | string | null): string {
  if (!date) return "—";
  return new Date(date).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export default function LeadsTab({
  emailitConsent,
  campaignId,
  initialPage,
  onImported,
}: {
  emailitConsent?: boolean;
  campaignId: string;
  initialPage: LeadPage;
  onImported: () => void;
}) {
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const search = useDebounced(query);
  const [selection, setSelection] = useState<Selection>(emptySelection);
  const [busy, setBusy] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [showPeople, setShowPeople] = useState(false);
  const dialogs = useDialogs();
  async function editEmailitPermission(leadId: string) {
          const evidence = await dialogs.prompt({
            title: "Record recipient permission",
            description: "Enter the source and date of the recipient’s permission. Leave it empty to revoke permission.",
            label: "Permission evidence", allowEmpty: true, confirmLabel: "Save permission",
          });
          if (evidence === null) return;
          try {
            const response = await fetch(`/api/outreach/campaigns/${campaignId}/emailit`, {
              method: "PUT", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: "consent", leadId: leadId, evidence }),
            });
            const result = await response.json().catch(() => null);
            if (!response.ok) throw new Error(result?.error ?? "Could not save permission.");
            await dialogs.alert({ title: evidence.trim() ? "Recipient permission saved" : "Recipient permission revoked" });
          } catch (cause) { await dialogs.alert({ title: cause instanceof Error ? cause.message : "Could not save permission.", variant: "error" }); }
  }
  const [activeLeadId, setActiveLeadId] = useState<string | null>(null);

  // Rows accumulate across pages rather than being replaced, so the table grows
  // as you scroll. `meta` holds everything about the result set that isn't the
  // rows themselves — total, counts, and which page was last appended.
  const [leads, setLeads] = useState(initialPage.leads);
  const [meta, setMeta] = useState<Omit<LeadPage, "leads">>({
    total: initialPage.total,
    page: initialPage.page,
    pageSize: initialPage.pageSize,
    counts: initialPage.counts,
    sequenceLength: initialPage.sequenceLength,
  });
  const [loading, setLoading] = useState(false);
  const firstRender = useRef(true);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  // Guards the scroll handler against firing a second request for the same page
  // while the first is still in flight — a ref, not state, because the observer
  // callback closes over the value at registration time.
  const loadingRef = useRef(false);

  const load = useCallback(
    async (opts: { page?: number; append?: boolean } = {}) => {
      const page = opts.page ?? 1;
      if (loadingRef.current) return;
      loadingRef.current = true;
      setLoading(true);
      try {
        const qs = new URLSearchParams({
          page: String(page),
          pageSize: String(initialPage.pageSize),
        });
        if (filter !== "all") qs.set("filter", filter);
        if (search.trim()) qs.set("search", search.trim());
        const res = await fetch(`/api/outreach/campaigns/${campaignId}/leads?${qs}`);
        if (!res.ok) return;
        const next = (await res.json()) as LeadPage;
        setLeads((prev) => {
          if (!opts.append) return next.leads;
          // De-dupe by id: a lead whose status changes between requests can
          // shift across the page boundary and arrive twice.
          const seen = new Set(prev.map((l) => l.id));
          return [...prev, ...next.leads.filter((l) => !seen.has(l.id))];
        });
        setMeta({
          total: next.total,
          page: next.page,
          pageSize: next.pageSize,
          counts: next.counts,
          sequenceLength: next.sequenceLength,
        });
      } finally {
        loadingRef.current = false;
        setLoading(false);
      }
    },
    [campaignId, filter, search, initialPage.pageSize],
  );

  // A filter or search change restarts from page 1, replaces the rows and clears the selection.
  // The first render already has the server-rendered page 1.
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    setSelection(emptySelection);
    void load({ page: 1 });
  }, [search, filter, load]);

  const counts = meta.counts;
  const steps = Math.max(1, meta.sequenceLength);
  const hasMore = leads.length < meta.total;

  // Infinite scroll: fetch the next page when the sentinel below the table
  // comes into view. rootMargin starts the request before it is actually
  // visible, so the rows are usually there by the time you reach them.
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMore) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && !loadingRef.current) {
          void load({ page: meta.page + 1, append: true });
        }
      },
      { rootMargin: "300px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasMore, meta.page, load]);

  const filtering = Boolean(search.trim()) || filter !== "all";
  const selected = selectedCount(selection, meta.total);
  const chosen = () => leads.filter((lead) => isSelected(selection, lead.id)).map((lead) => lead.id);

  async function stop() {
    const ids = chosen();
    if (!await dialogs.confirm({ title: `Stop the sequence for ${ids.length} lead${ids.length === 1 ? "" : "s"}?`,
      description: "No further steps are sent to them. Replies still arrive in the inbox.", confirmLabel: "Stop sequence", variant: "error" })) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/outreach/campaigns/${campaignId}/leads/bulk`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "stop", selection: { ids } }) });
      const result = await response.json().catch(() => null) as { applied?: number; skipped?: { reason: string; count: number }[]; error?: string } | null;
      if (!response.ok) throw new Error(result?.error ?? "Could not stop these leads.");
      const skipped = (result?.skipped ?? []).filter((item) => item.count > 0).map((item) => `${item.count} ${item.reason.toLowerCase()}`).join(", ");
      toast.success(`${result?.applied ?? 0} stopped`, { description: skipped ? `Skipped: ${skipped}.` : undefined });
      setSelection(emptySelection); void load({ page: 1 });
    } catch (cause) {
      toast.error("Could not stop", { description: cause instanceof Error ? cause.message : undefined });
    } finally { setBusy(false); }
  }

  /** Researches the selected leads on the server (ADR-006): People into the research store, imported leads in Baserow. */
  async function research() {
    const ids = chosen();
    setBusy(true);
    try {
      const response = await fetch(`/api/outreach/campaigns/${campaignId}/generation-jobs`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "start", kind: "research", selection: { ids } }) });
      const result = await response.json().catch(() => null) as { job?: { total: number }; error?: string } | null;
      if (!response.ok) throw new Error(result?.error ?? "Could not start research.");
      toast.ai(`Researching ${result?.job?.total ?? ids.length} lead${ids.length === 1 ? "" : "s"}`, { description: "This runs on the server. Verified research is used for their emails." });
      setSelection(emptySelection);
    } catch (cause) {
      toast.error("Could not start research", { description: cause instanceof Error ? cause.message : undefined });
    } finally { setBusy(false); }
  }

  const columns: DataColumn<Lead>[] = [
    { id: "lead", header: "Lead", cell: (lead) => {
      const name = [lead.firstName, lead.lastName].filter(Boolean).join(" ") || lead.email;
      return (
        <span className="flex min-w-0 items-center gap-3">
          <Avatar.Root size="32" color={avatarColor(lead.email)}>{initials(lead.email, lead.firstName, lead.lastName)}</Avatar.Root>
          <span className="min-w-0">
            <span className="block truncate text-label-sm text-text-strong-950">{name}</span>
            <span className="block truncate text-paragraph-xs text-text-sub-600">{lead.email}</span>
          </span>
        </span>
      );
    } },
    { id: "message", header: "Last message", hideBelow: "lg", className: "w-72",
      cell: (lead) => <span className="line-clamp-2 text-paragraph-sm text-text-sub-600">{snippet(lead.lastMessageBody ?? lead.lastMessageSubject)}</span> },
    { id: "progress", header: "Progress", hideBelow: "md", className: "w-48", cell: (lead) => {
      const done = Math.min(lead.sentCount, steps);
      return (
        <span className="flex items-center gap-2.5">
          <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-bg-weak-50">
            <span className="block h-full rounded-full" style={{ width: `${Math.round((done / steps) * 100)}%`, backgroundColor: CHANNEL_META.email.color }} />
          </span>
          <span className="shrink-0 text-paragraph-xs tabular-nums text-text-sub-600">{done}/{steps}</span>
        </span>
      );
    } },
    { id: "next", header: "Next send", hideBelow: "sm", className: "w-40 whitespace-nowrap", cell: (lead) => <span className="text-paragraph-sm text-text-sub-600">{nextSend(lead.nextSendAt)}</span> },
    { id: "status", header: "Status", className: "w-40", cell: (lead) => (
      <Badge.Root size="medium" variant="lighter" color={STATUS_COLOR[lead.sequenceStatus]}><Badge.Dot />{STATUS_LABEL[lead.sequenceStatus]}</Badge.Root>) },
  ];

  return (
    <div>
      <Frame>
        <FrameHeader
          title="Leads"
          description={filtering ? `${meta.total.toLocaleString("en-US")} ${meta.total === 1 ? "lead matches" : "leads match"}. Select a lead to see its emails.` : "Select a lead to see its emails and replies."}
          actions={
            <>
              <Button.Root variant="neutral" mode="stroke" size="xsmall" onClick={() => setShowPeople(true)}>
                <Button.Icon as={RiAddLine} />
                Add from People
              </Button.Root>
              <Button.Root variant="primary" mode="filled" size="xsmall" onClick={() => setShowImport(true)}>
                <Button.Icon as={RiUploadCloud2Line} />
                Upload CSV
              </Button.Root>
            </>
          }
        />
        <FramePanel className="space-y-3 p-2 sm:p-3">
          <FilterBar search={query} onSearch={setQuery} placeholder="Search name, email or company" active={filter !== "all" ? 1 : 0}
            onClear={() => { setQuery(""); setFilter("all"); }}>
            <Select.Root size="small" value={filter} onValueChange={setFilter}>
              <Select.Trigger className="w-48" aria-label="Filter by status"><Select.Value /></Select.Trigger>
              <Select.Content>
                {FILTERS.map((f) => (
                  <Select.Item key={f.id} value={f.id}>{f.label} · {(counts[f.id] ?? 0).toLocaleString("en-US")}</Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          </FilterBar>

          {selected > 0 && (
            <BulkActionBar count={selected} total={meta.total} allMatching={false} pageFull={pageState(selection, leads.map((lead) => lead.id)) === "all"}
              onClear={() => setSelection(emptySelection)} noun="lead">
              <BulkAction disabled={busy} onClick={() => void research()}>Research</BulkAction>
              <BulkAction tone="danger" disabled={busy} onClick={() => void stop()}>Stop sequence</BulkAction>
            </BulkActionBar>
          )}

          <DataTable label="Campaign leads" columns={columns} rows={leads} rowId={(lead) => lead.id} loading={false} refreshing={loading && meta.page === 1}
            selection={selection} onSelectionChange={setSelection} onOpen={(lead) => setActiveLeadId(lead.id)} activeId={activeLeadId}
            empty={<EmptyState icon={RiGroupLine} title={meta.total === 0 && !filtering ? "No leads yet" : "No leads match"}
              description={meta.total === 0 && !filtering ? "Upload a CSV or add people to get started." : "Try another status or search."} />} />

          {meta.total > 0 && (
            <>
              {/* Watched by the observer above — crossing it pulls the next page. */}
              <div ref={sentinelRef} aria-hidden="true" className="h-px" />
              <div className="mt-2 flex items-center justify-center gap-3 border-t border-stroke-soft-200 pt-3">
                <p className="text-paragraph-xs text-text-sub-600">
                  {loading
                    ? "Loading more…"
                    : hasMore
                      ? `Showing ${leads.length.toLocaleString("en-US")} of ${meta.total.toLocaleString("en-US")}`
                      : `All ${meta.total.toLocaleString("en-US")} ${meta.total === 1 ? "lead" : "leads"} loaded`}
                </p>
                {/* Keyboard and no-JS-observer fallback for reaching the next page. */}
                {hasMore && !loading && (
                  <Button.Root variant="neutral" mode="stroke" size="xsmall" onClick={() => void load({ page: meta.page + 1, append: true })}>
                    Load more
                  </Button.Root>
                )}
              </div>
            </>
          )}
        </FramePanel>
      </Frame>

      {showImport && (
        <ImportCampaignLeadsModal
          campaignId={campaignId}
          onClose={() => setShowImport(false)}
          onImported={onImported}
        />
      )}

      {showPeople && (
        <AddPeopleToCampaignModal
          campaignId={campaignId}
          channel="email"
          onClose={() => setShowPeople(false)}
          onAdded={(result) => {
            onImported();
            void dialogs.alert({
              title: `Added ${result.added} of ${result.requested} selected contacts`,
              description: `${result.skippedDuplicate} already enrolled · ${result.skippedMissingIdentity} invalid or unavailable · ${result.skippedSuppressed} suppressed${result.skippedOtherCampaignType ? ` · ${result.skippedOtherCampaignType} already in another email campaign` : ""}${result.syncPending ? ` · ${result.syncPending} Baserow updates pending` : ""}`,
            });
          }}
        />
      )}

      {activeLeadId && (
        <LeadActivityPanel
          campaignId={campaignId}
          leadId={activeLeadId}
          onEmailitPermission={emailitConsent ? () => void editEmailitPermission(activeLeadId) : undefined}
          onClose={() => setActiveLeadId(null)}
        />
      )}
    </div>
  );
}

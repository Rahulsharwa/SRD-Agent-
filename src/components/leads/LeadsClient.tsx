"use client";
/* eslint-disable @next/next/no-html-link-for-pages -- the template is a file download from an API route, not a page */

import { useDialogs } from "@/components/DialogProvider";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { RiArrowDownLine, RiArrowLeftSLine, RiArrowRightSLine, RiArrowUpLine, RiDownloadLine, RiMore2Line, RiSearchLine, RiTable2, RiUpload2Line, RiListCheck2, RiUserSearchLine, RiBuilding2Line, RiUserLine } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import * as Dropdown from "@/components/alignui/dropdown";
import * as Input from "@/components/alignui/input";
import * as Pagination from "@/components/alignui/pagination";
import * as Select from "@/components/alignui/select";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { ErrorState } from "@/components/crm/CrmLayout";
import { EmptyState } from "@/components/page/EmptyState";
import { PageContainer, PageHeader } from "@/components/page/PageHeader";
import { PageTabs } from "@/components/page/PageTabs";
import { cn } from "@/utils/cn";
import { CompaniesTable } from "./CompaniesTable";
import { LeadsFilterPopover, type Subcategory } from "./LeadsFilterPopover";
import { ImportWizard } from "./ImportWizard";
import type { LeadListView } from "@/lib/leads/lists.server";
import type { LeadSelection } from "./LeadSelection";
import { PeopleTable } from "./PeopleTable";
import { activeFilterCount, EMPTY_FILTERS, PAGE_SIZE, SORTS, type CompanyRow, type Direction, type LeadsTab, type PeopleFilters, type PersonRow } from "./leadTypes";

type ListState<F> = { query: string; filters: F; sort: string; direction: Direction; page: number };
type Data<R> = { rows: R[]; total: number } | null;
type Props = { initialTab: LeadsTab; initialRows: PersonRow[] | CompanyRow[]; initialTotal: number; canDelete: boolean };

const DEFAULT_SORT = "updated";
const DESC_FIRST = new Set(["updated", "people", "created"]);
const freshList = <F,>(filters: F): ListState<F> => ({ query: "", filters, sort: DEFAULT_SORT, direction: "desc", page: 0 });
const freshPeople = () => freshList<PeopleFilters>(EMPTY_FILTERS);
const freshCompanies = () => freshList<null>(null);

function requestUrl(tab: LeadsTab, state: ListState<PeopleFilters | null>): string {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(state.page * PAGE_SIZE), sort: state.sort, direction: state.direction });
  if (state.query.trim()) params.set("q", state.query.trim());
  const f = state.filters;
  if (tab === "people" && f) {
    if (f.campaignChannel) params.set("campaignChannel", f.campaignChannel);
    if (f.hasEmail) params.set("hasEmail", "true");
    if (f.hasLinkedin) params.set("hasLinkedin", "true");
    if (f.crmCategory) params.set("crmCategory", f.crmCategory);
    if (f.crmSubcategoryId) params.set("crmSubcategoryId", f.crmSubcategoryId);
    if (f.crmWorkflowState) params.set("crmWorkflowState", f.crmWorkflowState);
    if (f.crmAiChange) params.set("crmAiChange", "true");
    if (f.listId) params.set("listId", f.listId);
  }
  return `/api/leads/${tab}?${params}`;
}

function pageItems(current: number, pages: number): Array<number | "gap-start" | "gap-end"> {
  if (pages <= 7) return Array.from({ length: pages }, (_, index) => index);
  const items: Array<number | "gap-start" | "gap-end"> = [0];
  const start = Math.max(1, Math.min(current - 1, pages - 4));
  const end = Math.min(pages - 2, Math.max(current + 1, 3));
  if (start > 1) items.push("gap-start");
  for (let index = start; index <= end; index += 1) items.push(index);
  if (end < pages - 2) items.push("gap-end");
  items.push(pages - 1);
  return items;
}

export default function LeadsClient({ initialTab, initialRows, initialTotal, canDelete }: Props) {
  const dialogs = useDialogs();
  const [deleting, setDeleting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [selecting, setSelecting] = useState(false);
  const [deleteStatus, setDeleteStatus] = useState("");
  const pathname = usePathname();
  const [tab, setTab] = useState<LeadsTab>(initialTab);
  const [peopleState, setPeopleState] = useState(freshPeople);
  const [companiesState, setCompaniesState] = useState(freshCompanies);
  const [peopleData, setPeopleData] = useState<Data<PersonRow>>(initialTab === "people" ? { rows: initialRows as PersonRow[], total: initialTotal } : null);
  const [companiesData, setCompaniesData] = useState<Data<CompanyRow>>(initialTab === "companies" ? { rows: initialRows as CompanyRow[], total: initialTotal } : null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [reloadToken, setReloadToken] = useState(0);
  const [showImport, setShowImport] = useState(false);
  const [subcategories, setSubcategories] = useState<Subcategory[]>([]);
  const [lists, setLists] = useState<LeadListView[]>([]);
  const [listBusy, setListBusy] = useState(false);
  const skipUrl = useRef<string | null>(requestUrl(initialTab, initialTab === "people" ? freshPeople() : freshCompanies()));

  const [loadedUrl, setLoadedUrl] = useState(() => requestUrl(initialTab, initialTab === "people" ? freshPeople() : freshCompanies()));
  const isPeople = tab === "people";
  const state = isPeople ? peopleState : companiesState;
  const data = isPeople ? peopleData : companiesData;
  const operationBusy = deleting || selecting;
  const url = useMemo(() => requestUrl(tab, state), [tab, state]);

  const listPending = loading || loadedUrl !== url;

  const loadLists = useCallback(() => {
    void fetch("/api/leads/lists").then((response) => response.ok ? response.json() : null).then((body) => {
      if (Array.isArray(body?.lists)) setLists(body.lists);
    }).catch(() => undefined);
  }, []);
  useEffect(loadLists, [loadLists]);

  useEffect(() => {
    void fetch("/api/crm/categories").then((response) => response.json()).then((body) => {
      const categories = Array.isArray(body.categories) ? body.categories : [];
      setSubcategories(categories.flatMap((category: { subcategories?: Subcategory[] }) => category.subcategories ?? []));
    }).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (skipUrl.current === url && reloadToken === 0) { skipUrl.current = null; return; }
    skipUrl.current = null;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoading(true); setError("");
      try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) throw new Error(`Unable to load ${tab}`);
        const body = await response.json() as { people?: PersonRow[]; companies?: CompanyRow[]; total: number };
        if (controller.signal.aborted) return;
        if (tab === "people") setPeopleData({ rows: body.people ?? [], total: body.total });
        else setCompaniesData({ rows: body.companies ?? [], total: body.total });
      } catch (cause) {
        if (!(cause instanceof DOMException && cause.name === "AbortError")) setError(cause instanceof Error ? cause.message : `Unable to load ${tab}`);
      } finally {
        if (!controller.signal.aborted) { setLoadedUrl(url); setLoading(false); }
      }
    }, state.query ? 250 : 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
    // `state.query` only picks the debounce; `url` already encodes it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, reloadToken]);

  const switchTab = (next: string) => {
    if (next !== "people" && next !== "companies") return;
    if (next === tab || operationBusy) return;
    setSelected(new Set());
    setDeleteStatus("");
    setError("");
    setLoading(false);
    if (next === "people") { setPeopleState(freshPeople()); setPeopleData(null); } else { setCompaniesState(freshCompanies()); setCompaniesData(null); }
    setTab(next);
    // Native history, which Next keeps in sync with useSearchParams: the tab
    // lives in the URL without re-running the server page for rows we fetch here.
    window.history.replaceState(null, "", `${pathname}?tab=${next}`);
  };

  // A company row opens the People tab searched to its domain.
  const openCompany = (row: CompanyRow) => {
    if (operationBusy) return;
    setSelected(new Set());
    setDeleteStatus("");
    setError("");
    setLoading(false);
    setPeopleState({ ...freshPeople(), query: row.company.domain });
    setPeopleData(null);
    setTab("people");
    window.history.replaceState(null, "", `${pathname}?tab=people`);
  };

  const patch = useCallback((change: Partial<ListState<PeopleFilters | null>>) => {
    if (change.page === undefined) setSelected(new Set());
    if (isPeople) setPeopleState((current) => ({ ...current, ...change, filters: (change.filters ?? current.filters) as PeopleFilters, page: change.page ?? 0 }));
    else setCompaniesState((current) => ({ ...current, ...change, filters: null, page: change.page ?? 0 }));
  }, [isPeople]);

  const onSort = (key: string) => {
    if (operationBusy) return;
    if (state.sort === key) patch({ direction: state.direction === "asc" ? "desc" : "asc" });
    else patch({ sort: key, direction: DESC_FIRST.has(key) ? "desc" : "asc" });
  };

  const total = data?.total ?? 0;
  const noun = isPeople ? "people" : "companies";
  const rowCount = data?.rows.length ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const filtersOn = isPeople ? activeFilterCount(peopleState.filters) : 0;
  const searching = Boolean(state.query.trim());
  const from = rowCount ? state.page * PAGE_SIZE + 1 : 0;
  const to = state.page * PAGE_SIZE + rowCount;
  const showEmpty = data !== null && !rowCount && !listPending && !error;
  const refetch = () => setReloadToken((value) => value + 1);

  async function deleteRecord(entity: LeadsTab, id: string, name: string) {
    if (operationBusy || listPending) return;
    const confirmed = await dialogs.confirm({
      title: `Delete ${name}?`,
      description: entity === "people" ? "This permanently deletes the person from Leads. Linked campaign and CRM history is protected." : "This permanently deletes the company from Leads. Companies with linked people are protected.",
      confirmLabel: entity === "people" ? "Delete person" : "Delete company", variant: "error",
    });
    if (!confirmed) return;
    setDeleting(true);
    setDeleteStatus("");
    try {
      const res = await fetch(`/api/leads/${entity}/${id}`, { method: "DELETE" });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error ?? "Could not delete this lead record.");
      }
      setDeleteStatus(`Deleted ${name}.`);
      setSelected((current) => { const next = new Set(current); next.delete(id); return next; });
      if (rowCount === 1 && state.page > 0) patch({ page: state.page - 1 });
      refetch();
    } catch (cause) { setDeleteStatus(cause instanceof Error ? cause.message : "Could not delete this lead record."); }
    finally { setDeleting(false); }
  }

  const pageIds = data?.rows.map((row) => "person" in row ? row.person.id : row.company.id) ?? [];
  const selection: LeadSelection | undefined = canDelete ? {
    selected, disabled: operationBusy || listPending || Boolean(error),
    toggle(ids, checked) {
      setSelected((current) => {
        const next = new Set(current);
        for (const id of ids) {
          if (checked) next.add(id);
          else next.delete(id);
        }
        return next;
      });
    },
  } : undefined;
  const allPageSelected = pageIds.length > 0 && pageIds.every((id) => selected.has(id));

  async function selectAllMatches() {
    if (operationBusy || listPending || !allPageSelected) return;
    setSelecting(true);
    setDeleteStatus("");
    try {
      const ids = new Set<string>();
      // Collect concrete IDs before confirmation so later changes to the results cannot add records to the deletion.
      const batchSize = 100;
      const query = new URLSearchParams(requestUrl(tab, state).split("?")[1]);
      query.set("limit", String(batchSize));
      for (let offset = 0; offset < total; offset += batchSize) {
        query.set("offset", String(offset));
        const response = await fetch(`/api/leads/${tab}?${query}`, { cache: "no-store" });
        if (!response.ok) throw new Error("Could not load all matching records.");
        const body = await response.json() as { people?: PersonRow[]; companies?: CompanyRow[]; total: number };
        if (body.total !== total) throw new Error("The results changed. Refresh the list and select again.");
        for (const row of body.people ?? body.companies ?? []) ids.add("person" in row ? row.person.id : row.company.id);
      }
      if (ids.size !== total) throw new Error("The results changed. Refresh the list and select again.");
      setSelected(ids);
    } catch (cause) { setDeleteStatus(cause instanceof Error ? cause.message : "Could not select all matching records."); }
    finally { setSelecting(false); }
  }

  async function deleteSelected() {
    if (operationBusy || listPending || !selected.size) return;
    const ids = [...selected];
    const confirmed = await dialogs.confirm({
      title: `Delete ${ids.length.toLocaleString()} selected ${ids.length === 1 ? (isPeople ? "person" : "company") : noun}?`,
      description: "Deletion is permanent. Records with linked contacts, campaign activity, or CRM history will be skipped.",
      confirmLabel: "Delete selected", variant: "error",
    });
    if (!confirmed) return;
    setDeleting(true);
    setDeleteStatus("");
    const counts = { deleted: 0, linked: 0, missing: 0, failed: 0 };
    let remaining = ids.length;
    try {
      for (let offset = 0; offset < ids.length; offset += PAGE_SIZE) {
        const chunk = ids.slice(offset, offset + PAGE_SIZE);
        const response = await fetch("/api/leads/bulk-delete", {
          method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ entity: tab, ids: chunk }),
        });
        if (!response.ok) break;
        const result = await response.json() as typeof counts;
        counts.deleted += result.deleted;
        counts.linked += result.linked;
        counts.missing += result.missing;
        counts.failed += result.failed;
        remaining -= chunk.length;
      }
    } catch { /* Report remaining requests as unconfirmed. */ }
    finally {
      setDeleteStatus([
        `Deleted ${counts.deleted.toLocaleString()}.`,
        counts.linked ? `${counts.linked.toLocaleString()} linked records skipped.` : "",
        counts.missing ? `${counts.missing.toLocaleString()} records already absent.` : "",
        counts.failed ? `${counts.failed.toLocaleString()} records could not be deleted.` : "",
        remaining ? `${remaining.toLocaleString()} records could not be confirmed. Review the refreshed list before retrying.` : "",
      ].filter(Boolean).join(" "));
      setSelected(new Set());
      patch({ page: 0 });
      refetch();
      setDeleting(false);
    }
  }

  async function addSelectedToList(listId: string | null) {
    if (operationBusy || listBusy || !selected.size) return;
    let target = listId ? lists.find((list) => list.id === listId) ?? null : null;
    setListBusy(true);
    setDeleteStatus("");
    try {
      if (!target) {
        const name = await dialogs.prompt({ title: "New list", description: `Add ${selected.size.toLocaleString()} selected ${selected.size === 1 ? "person" : "people"} to a new list.`, placeholder: "List name", confirmLabel: "Create list" });
        if (!name?.trim()) return;
        const created = await fetch("/api/leads/lists", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: name.trim() }) });
        const body = await created.json().catch(() => null);
        if (!created.ok) throw new Error(body?.error ?? "Could not create the list.");
        target = { id: body.id, name: body.name } as LeadListView;
      }
      const ids = [...selected];
      let added = 0;
      for (let offset = 0; offset < ids.length; offset += 1000) {
        const response = await fetch(`/api/leads/lists/${target.id}/members`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ personIds: ids.slice(offset, offset + 1000) }),
        });
        const body = await response.json().catch(() => null);
        if (!response.ok) throw new Error(body?.error ?? "Could not add to the list.");
        added += Number(body?.added ?? 0);
      }
      setDeleteStatus(`Added ${added.toLocaleString()} to ${target.name}${added < ids.length ? ` (${(ids.length - added).toLocaleString()} already in it)` : ""}.`);
      loadLists();
    } catch (cause) { setDeleteStatus(cause instanceof Error ? cause.message : "Could not add to the list."); }
    finally { setListBusy(false); }
  }

  const table = isPeople
    ? <PeopleTable rows={error ? [] : peopleData?.rows ?? null} sort={state.sort} direction={state.direction} onSort={onSort} loading={listPending} selection={selection} onDelete={canDelete && !operationBusy && !listPending ? (row) => void deleteRecord("people", row.person.id, row.person.fullName || "this person") : undefined} />
    : <CompaniesTable rows={error ? [] : companiesData?.rows ?? null} sort={state.sort} direction={state.direction} onSort={onSort} loading={listPending} selection={selection} onOpen={openCompany} onDelete={canDelete && !operationBusy && !listPending ? (row) => void deleteRecord("companies", row.company.id, row.company.name || row.company.domain) : undefined} />;

  const tabs = [
    { value: "people" as const, label: "People", icon: RiUserLine },
    { value: "companies" as const, label: "Companies", icon: RiBuilding2Line },
  ];

  return (
    <main className="h-full w-full overflow-y-auto bg-bg-white-0">
      <PageContainer>
        <PageHeader
          title="Leads"
          description="Every person and company you can reach, with their outreach and CRM state."
          actions={isPeople && <Button.Root variant="primary" mode="filled" size="small" disabled={operationBusy} onClick={() => setShowImport(true)}><Button.Icon as={RiUpload2Line} />Import</Button.Root>}
        />

        <PageTabs className="mt-6" label="Lead type" tabs={tabs} value={tab} onChange={switchTab} />

        <Frame className="mt-5">
          <FrameHeader
            title={isPeople ? "People" : "Companies"}
            description={<span aria-live="polite">{data ? `${total.toLocaleString("en-US")} ${total === 1 ? (isPeople ? "person" : "company") : noun}${filtersOn || searching ? " match" : ""}` : `Loading ${noun}…`}</span>}
            actions={
              <>
                <Input.Root size="small" className="w-40 sm:w-72">
                  <Input.Wrapper>
                    <Input.Icon as={RiSearchLine} />
                    <Input.Input type="search" aria-label={`Search ${noun}`} placeholder={isPeople ? "Search people…" : "Search companies…"} value={state.query} disabled={operationBusy} onChange={(event) => patch({ query: event.target.value })} />
                  </Input.Wrapper>
                </Input.Root>
                {isPeople && lists.length > 0 && (
                  <div className="w-40">
                    <Select.Root size="small" value={peopleState.filters.listId} disabled={operationBusy} onValueChange={(listId) => patch({ filters: { ...peopleState.filters, listId } })}>
                      <Select.Trigger aria-label="Lead list"><Select.Value /></Select.Trigger>
                      <Select.Content>
                        <Select.Item value="">All lists</Select.Item>
                        {lists.map((list) => <Select.Item key={list.id} value={list.id}>{list.name} ({list.members.toLocaleString("en-US")})</Select.Item>)}
                      </Select.Content>
                    </Select.Root>
                  </div>
                )}
                {isPeople && (
                  <LeadsFilterPopover
                    filters={peopleState.filters}
                    subcategories={subcategories}
                    onChange={(change) => !operationBusy && patch({ filters: { ...peopleState.filters, ...change } })}
                    onClear={() => !operationBusy && patch({ filters: EMPTY_FILTERS })}
                  />
                )}
                <Dropdown.Root>
                  <Dropdown.Trigger asChild>
                    <Button.Root variant="neutral" mode="stroke" size="small" aria-label="More options"><Button.Icon as={RiMore2Line} /></Button.Root>
                  </Dropdown.Trigger>
                  <Dropdown.Content align="end">
                    <Dropdown.Item asChild><Link href="/settings/columns"><Dropdown.ItemIcon as={RiTable2} />Manage lead columns</Link></Dropdown.Item>
                    {isPeople && <Dropdown.Item asChild><a href="/api/leads/people/import/template"><Dropdown.ItemIcon as={RiDownloadLine} />Download import template</a></Dropdown.Item>}
                    <Dropdown.Separator />
                    <p className="px-2 pb-1 pt-1.5 text-label-xs text-text-soft-400">Sort by</p>
                    {SORTS[tab].map((option) => {
                      const active = state.sort === option.key;
                      return (
                        <Dropdown.Item key={option.key} onSelect={() => onSort(option.key)} className={cn(active && "text-text-strong-950")}>
                          <span className="flex-1">{option.label}</span>
                          {active && <Dropdown.ItemIcon as={state.direction === "asc" ? RiArrowUpLine : RiArrowDownLine} aria-label={state.direction === "asc" ? "ascending" : "descending"} className="size-4" />}
                        </Dropdown.Item>
                      );
                    })}
                  </Dropdown.Content>
                </Dropdown.Root>
              </>
            }
          />
          {canDelete && selected.size > 0 && <div className="flex flex-wrap items-center gap-2 border-b border-stroke-soft-200 px-3 py-2">
            <span role="status" className="text-paragraph-sm">{selecting ? "Selecting matching records…" : `${selected.size.toLocaleString()} selected`}</span>
            {allPageSelected && selected.size < total && <Button.Root variant="neutral" mode="stroke" size="small" disabled={operationBusy || listPending} onClick={() => void selectAllMatches()}>
              Select all {total.toLocaleString()} matches
            </Button.Root>}
            <Button.Root variant="neutral" mode="ghost" size="small" disabled={operationBusy} onClick={() => setSelected(new Set())}>Clear selection</Button.Root>
            {isPeople && <Dropdown.Root>
              <Dropdown.Trigger asChild>
                <Button.Root variant="neutral" mode="stroke" size="small" disabled={operationBusy || listBusy || listPending}><Button.Icon as={RiListCheck2} />{listBusy ? "Adding…" : "Add to list"}</Button.Root>
              </Dropdown.Trigger>
              <Dropdown.Content align="start">
                <Dropdown.Item onSelect={() => void addSelectedToList(null)}>New list…</Dropdown.Item>
                {lists.length > 0 && <Dropdown.Separator />}
                {lists.map((list) => <Dropdown.Item key={list.id} onSelect={() => void addSelectedToList(list.id)}>{list.name}</Dropdown.Item>)}
              </Dropdown.Content>
            </Dropdown.Root>}
            <Button.Root variant="error" mode="stroke" size="small" disabled={operationBusy || listPending} onClick={() => void deleteSelected()}>
              {deleting ? "Deleting…" : "Delete selected"}
            </Button.Root>
          </div>}
          {deleteStatus && <p role="status" className="px-3 py-2 text-paragraph-sm">{deleteStatus}</p>}
          <FramePanel className="p-2 sm:p-2">
            {error && <div className="p-2"><ErrorState message={error} onRetry={refetch} /></div>}
            {showEmpty ? (
              <EmptyState
                icon={isPeople ? RiUserSearchLine : RiBuilding2Line}
                title={filtersOn || searching ? `No ${noun} match ${filtersOn ? "these filters" : "this search"}` : `No ${noun} yet`}
                description={filtersOn || searching ? "Try broadening your search or changing a filter." : isPeople ? "Import a spreadsheet to add people." : "Companies appear as people are imported."}
                action={
                  filtersOn > 0 || searching
                    ? <Button.Root variant="neutral" mode="stroke" size="small" onClick={() => patch({ query: "", ...(isPeople ? { filters: EMPTY_FILTERS } : {}) })}>Clear {filtersOn ? "filters" : "search"}</Button.Root>
                    : isPeople && <Button.Root variant="primary" mode="filled" size="small" disabled={operationBusy} onClick={() => setShowImport(true)}><Button.Icon as={RiUpload2Line} />Import people</Button.Root>
                }
              />
            ) : table}
          </FramePanel>
          {(rowCount > 0 || pages > 1) && (
            <nav aria-label="Pagination" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 pb-1 pt-2.5">
              <p className="text-paragraph-sm tabular-nums text-text-sub-600">{rowCount ? `${from.toLocaleString("en-US")}–${to.toLocaleString("en-US")} of ${total.toLocaleString("en-US")}` : `0 ${noun}`}</p>
              {pages > 1 && (
                <Pagination.Root variant="basic" className="gap-1">
                  <Pagination.NavButton aria-label="Previous page" disabled={operationBusy || state.page === 0} onClick={() => patch({ page: state.page - 1 })} className="hover:bg-bg-white-0 disabled:text-text-disabled-300 disabled:hover:bg-transparent"><Pagination.NavIcon as={RiArrowLeftSLine} /></Pagination.NavButton>
                  <span className="hidden items-center gap-1 sm:flex">
                    {pageItems(state.page, pages).map((item) => typeof item === "number"
                      ? <Pagination.Item key={item} current={item === state.page} aria-current={item === state.page ? "page" : undefined} onClick={() => { if (!operationBusy && item !== state.page) patch({ page: item }); }} className={cn("tabular-nums ring-0 hover:bg-bg-white-0", item === state.page && "bg-bg-white-0 shadow-regular-xs ring-1 ring-stroke-soft-200")}>{(item + 1).toLocaleString("en-US")}</Pagination.Item>
                      : <span key={item} className="px-1 text-label-sm text-text-soft-400">…</span>)}
                  </span>
                  <span className="px-2 text-paragraph-sm tabular-nums text-text-sub-600 sm:hidden">{state.page + 1} / {pages}</span>
                  <Pagination.NavButton aria-label="Next page" disabled={operationBusy || state.page >= pages - 1} onClick={() => patch({ page: state.page + 1 })} className="hover:bg-bg-white-0 disabled:text-text-disabled-300 disabled:hover:bg-transparent"><Pagination.NavIcon as={RiArrowRightSLine} /></Pagination.NavButton>
                </Pagination.Root>
              )}
            </nav>
          )}
        </Frame>
        {showImport && <ImportWizard onClose={() => setShowImport(false)} onImported={() => { setPeopleState(freshPeople()); refetch(); loadLists(); }} />}
      </PageContainer>
    </main>
  );
}

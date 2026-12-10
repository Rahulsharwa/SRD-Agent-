"use client";

import { RiRefreshLine, RiSearchLine } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import { REVIEW_STATUS_LABEL, REVIEW_STATUSES, type ReviewStatus } from "@/lib/social/contract";
import { cn } from "@/utils/cn";

export type StatusFilter = ReviewStatus | "all";

/** Status tabs with counts, search, and Sync & refresh: one row on desktop, stacked on a phone. */
export function PostsToolbar({ filter, onFilter, counts, total, query, onQuery, busy, onRefresh }: {
  filter: StatusFilter;
  onFilter: (filter: StatusFilter) => void;
  counts: Record<ReviewStatus, number>;
  total: number;
  query: string;
  onQuery: (query: string) => void;
  busy: boolean;
  onRefresh: () => void;
}) {
  const tabs: { key: StatusFilter; label: string; count: number }[] = [
    { key: "all", label: "All", count: total },
    ...REVIEW_STATUSES.map((s) => ({ key: s, label: REVIEW_STATUS_LABEL[s], count: counts[s] })),
  ];
  return (
    <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
      <div role="group" aria-label="Filter by review status" className="-mx-4 flex gap-1 overflow-x-auto px-4 lg:mx-0 lg:px-0">
        {tabs.map((tab) => {
          const active = tab.key === filter;
          return (
            <button
              key={tab.key}
              type="button"
              aria-pressed={active}
              onClick={() => onFilter(tab.key)}
              className={cn(
                "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-3 text-label-sm transition-colors",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-base",
                active ? "bg-bg-strong-950 text-text-white-0" : "text-text-sub-600 hover:bg-bg-weak-50 hover:text-text-strong-950",
              )}
            >
              {tab.label}
              <span className={cn("tabular-nums text-label-xs", active ? "opacity-70" : "text-text-soft-400")}>{tab.count}</span>
            </button>
          );
        })}
      </div>
      <div className="flex items-center gap-2">
        <label className="relative min-w-0 flex-1 lg:w-64 lg:flex-none">
          <span className="sr-only">Search posts</span>
          <RiSearchLine aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-text-soft-400" />
          <input
            type="search"
            placeholder="Search title, asset or record"
            value={query}
            onChange={(e) => onQuery(e.target.value)}
            className="h-9 w-full rounded-lg bg-bg-white-0 pl-8 pr-2.5 text-paragraph-sm text-text-strong-950 ring-1 ring-inset ring-stroke-soft-200 placeholder:text-text-soft-400 focus:outline-none focus:ring-2 focus:ring-primary-base"
          />
        </label>
        <Button.Root variant="neutral" mode="stroke" size="small" disabled={busy} onClick={onRefresh} title="Send pending status updates to Baserow, then reload">
          <Button.Icon as={RiRefreshLine} className={cn(busy && "animate-spin")} />
          <span className="hidden sm:inline">{busy ? "Syncing…" : "Sync"}</span>
        </Button.Root>
      </div>
    </div>
  );
}

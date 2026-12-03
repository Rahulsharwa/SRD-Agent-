"use client";

import type { ReactNode } from "react";
import { RiCloseLine } from "@remixicon/react";
import { cn } from "@/utils/cn";

/**
 * What to do with the selected rows (ADR-005). Shows while anything is
 * selected; when a whole page is selected and more rows match, it offers
 * "Select all N matching". The count is announced politely.
 */
export function BulkActionBar({ count, total, allMatching, pageFull, onSelectAll, onClear, children, noun = "row", className }: {
  count: number;
  total: number;
  allMatching: boolean;
  /** Every row on the current page is selected. */
  pageFull: boolean;
  onSelectAll?: () => void;
  onClear: () => void;
  children: ReactNode;
  noun?: string;
  className?: string;
}) {
  if (!count) return null;
  const plural = (n: number) => `${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;
  return (
    <div role="region" aria-label="Bulk actions"
      className={cn("flex flex-wrap items-center gap-2 rounded-xl bg-bg-white-0 px-3 py-2 text-text-strong-950 shadow-regular-md ring-1 ring-inset ring-stroke-soft-200 animate-signal-in", className)}>
      <span aria-live="polite" className="text-label-sm tabular-nums">{plural(count)} selected</span>
      {pageFull && !allMatching && onSelectAll && total > count && (
        <button type="button" onClick={onSelectAll} className="rounded px-1 text-label-sm text-primary-base underline underline-offset-2 outline-none hover:text-primary-darker focus-visible:ring-2 focus-visible:ring-primary-base">
          Select all {plural(total)} matching
        </button>
      )}
      <div className="ml-auto flex flex-wrap items-center gap-1.5">{children}</div>
      <button type="button" onClick={onClear} aria-label="Clear selection"
        className="inline-flex size-8 items-center justify-center rounded-lg text-text-sub-600 outline-none hover:bg-bg-weak-50 hover:text-text-strong-950 focus-visible:ring-2 focus-visible:ring-primary-base">
        <RiCloseLine className="size-4" aria-hidden="true" />
      </button>
    </div>
  );
}

/** A compact action button for the bulk bar. */
export function BulkAction({ children, onClick, disabled, tone = "default" }: { children: ReactNode; onClick: () => void; disabled?: boolean; tone?: "default" | "danger" }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled}
      className={cn("inline-flex h-8 items-center gap-1.5 rounded-lg bg-bg-white-0 px-2.5 text-label-sm outline-none ring-1 ring-inset ring-stroke-soft-200 transition-colors duration-(--duration-fast) hover:bg-bg-weak-50 focus-visible:ring-2 focus-visible:ring-primary-base disabled:cursor-not-allowed disabled:opacity-50",
        tone === "danger" ? "text-error-base" : "text-text-strong-950")}>
      {children}
    </button>
  );
}

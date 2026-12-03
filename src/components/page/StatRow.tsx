import type { ComponentType } from "react";

/**
 * A slim row of live figures ("today", "next send") for a detail page's
 * header — lighter than a KpiStrip, so it doesn't compete with the headline
 * numbers below it. Two per row on mobile, all in one row from `lg`.
 */
export type StatRowItem = {
  label: string;
  value: string;
  icon: ComponentType<{ className?: string }>;
  /** Tooltip-free explanation, shown as the element's title. */
  hint?: string;
};

export function StatRow({ items, className = "" }: { items: StatRowItem[]; className?: string }) {
  return (
    <dl className={`grid grid-cols-2 gap-px overflow-hidden rounded-xl bg-stroke-soft-200 ring-1 ring-inset ring-stroke-soft-200 lg:grid-flow-col lg:grid-cols-none lg:auto-cols-fr ${className}`}>
      {items.map(({ label, value, icon: Icon, hint }) => (
        // Only dt + dd inside each group (valid <dl>); the dt's box is dropped so its icon and label sit in the grid.
        <div key={label} title={hint} className="grid min-w-0 grid-cols-[2rem_minmax(0,1fr)] items-center gap-x-3 bg-bg-white-0 px-4 py-3">
          <dt className="contents">
            <span aria-hidden className="row-span-2 flex size-8 items-center justify-center rounded-lg bg-bg-weak-50 ring-1 ring-inset ring-stroke-soft-200">
              <Icon className="size-4 text-text-sub-600" />
            </span>
            <span className="col-start-2 truncate text-paragraph-xs text-text-sub-600">{label}</span>
          </dt>
          <dd className="col-start-2 truncate text-label-md tabular-nums text-text-strong-950">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

"use client";

import { useRef, type KeyboardEvent, type ReactNode } from "react";
import * as Checkbox from "@/components/alignui/checkbox";
import { cn } from "@/utils/cn";
import { isSelected, pageState, setMany, toggle, type Selection } from "./selection";

export type DataColumn<T> = {
  id: string;
  header: ReactNode;
  cell: (row: T) => ReactNode;
  className?: string;
  /** Hidden below this breakpoint so a 390 px screen keeps the essentials. */
  hideBelow?: "sm" | "md" | "lg";
};

const HIDE = { sm: "hidden sm:table-cell", md: "hidden md:table-cell", lg: "hidden lg:table-cell" } as const;

/**
 * The app's list table (ADR-005): Signal tokens, optional row selection
 * (explicit or all-matching, see selection.ts), a keyboard path (↑/↓ move,
 * Enter opens, Space or X selects), and the page states: skeleton rows on
 * first load, dimmed rows while refetching, and an empty slot.
 */
export function DataTable<T>({
  label, columns, rows, rowId, selection, onSelectionChange, onOpen, activeId, loading = false, refreshing = false, empty, className, skeletonRows = 6,
}: {
  label: string;
  columns: DataColumn<T>[];
  rows: T[];
  rowId: (row: T) => string;
  selection?: Selection;
  onSelectionChange?: (next: Selection) => void;
  onOpen?: (row: T) => void;
  activeId?: string | null;
  loading?: boolean;
  /** Placeholder rows while loading: about one screen of the real page, so arriving rows don't shift what is below. */
  skeletonRows?: number;
  refreshing?: boolean;
  empty?: ReactNode;
  className?: string;
}) {
  const body = useRef<HTMLTableSectionElement>(null);
  const ids = rows.map(rowId);
  const header = selection ? pageState(selection, ids) : "none";
  const selectable = Boolean(selection && onSelectionChange);

  function focusRow(index: number) {
    body.current?.querySelectorAll<HTMLTableRowElement>("tr[data-row]")[index]?.focus();
  }
  function onKey(event: KeyboardEvent<HTMLTableRowElement>, row: T, index: number) {
    if (event.target !== event.currentTarget) return;
    if (event.key === "ArrowDown") { event.preventDefault(); focusRow(Math.min(index + 1, rows.length - 1)); }
    else if (event.key === "ArrowUp") { event.preventDefault(); focusRow(Math.max(index - 1, 0)); }
    else if (event.key === "Enter" && onOpen) { event.preventDefault(); onOpen(row); }
    else if ((event.key === " " || event.key === "x") && selectable) { event.preventDefault(); onSelectionChange!(toggle(selection!, rowId(row))); }
  }

  return (
    <div className={cn("w-full overflow-x-auto", className)}>
      <table className="w-full border-separate border-spacing-0 text-left" aria-label={label} aria-busy={loading || refreshing || undefined}>
        <thead>
          <tr>
            {selectable && (
              <th scope="col" className="w-10 border-b border-stroke-soft-200 bg-bg-weak-50 py-2 pl-3 first:rounded-tl-lg">
                <Checkbox.Root aria-label={header === "all" ? "Deselect this page" : "Select this page"} disabled={!rows.length}
                  checked={header === "all" ? true : header === "some" ? "indeterminate" : false}
                  onCheckedChange={() => onSelectionChange!(setMany(selection!, ids, header !== "all"))} />
              </th>
            )}
            {columns.map((column) => (
              <th key={column.id} scope="col" className={cn("border-b border-stroke-soft-200 bg-bg-weak-50 px-3 py-2 text-label-xs text-text-sub-600 first:rounded-tl-lg last:rounded-tr-lg",
                column.hideBelow && HIDE[column.hideBelow], column.className)}>{column.header}</th>
            ))}
          </tr>
        </thead>
        <tbody ref={body} className={cn("transition-opacity duration-(--duration-fast)", refreshing && "opacity-60")}>
          {loading ? Array.from({ length: skeletonRows }, (_, index) => (
            <tr key={index} aria-hidden="true">
              {selectable && <td className="border-b border-stroke-soft-200 py-3 pl-3"><span className="block size-4 rounded bg-bg-weak-50" /></td>}
              {columns.map((column) => (
                <td key={column.id} className={cn("border-b border-stroke-soft-200 px-3 py-3", column.hideBelow && HIDE[column.hideBelow])}>
                  <span className="block h-3.5 w-3/4 animate-pulse rounded bg-bg-weak-50" />
                </td>
              ))}
            </tr>
          )) : rows.length ? rows.map((row, index) => {
            const id = rowId(row);
            const picked = selection ? isSelected(selection, id) : false;
            return (
              <tr key={id} data-row tabIndex={index === 0 || id === activeId ? 0 : -1} aria-selected={selectable ? picked : undefined}
                aria-current={id === activeId ? "true" : undefined}
                onKeyDown={(event) => onKey(event, row, index)} onClick={onOpen ? () => onOpen(row) : undefined}
                className={cn("outline-none transition-colors duration-(--duration-fast) focus-visible:bg-bg-weak-50 focus-visible:shadow-[inset_2px_0_0_var(--color-primary-base)]",
                  onOpen && "cursor-pointer hover:bg-bg-weak-50", id === activeId && "bg-primary-alpha-10 hover:bg-primary-alpha-10", picked && id !== activeId && "bg-bg-weak-50")}>
                {selectable && (
                  <td className="border-b border-stroke-soft-200 py-2.5 pl-3" onClick={(event) => event.stopPropagation()}>
                    <Checkbox.Root aria-label={`Select row ${index + 1}`} checked={picked} onCheckedChange={(checked) => onSelectionChange!(toggle(selection!, id, checked === true))} />
                  </td>
                )}
                {columns.map((column) => (
                  <td key={column.id} className={cn("border-b border-stroke-soft-200 px-3 py-2.5 align-middle text-paragraph-sm text-text-strong-950",
                    column.hideBelow && HIDE[column.hideBelow], column.className)}>{column.cell(row)}</td>
                ))}
              </tr>
            );
          }) : (
            <tr><td colSpan={columns.length + (selectable ? 1 : 0)} className="px-3 py-10 text-center">{empty}</td></tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

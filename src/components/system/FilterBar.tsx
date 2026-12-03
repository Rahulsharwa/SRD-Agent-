"use client";

import type { ReactNode } from "react";
import { RiCloseLine, RiSearch2Line } from "@remixicon/react";
import * as Input from "@/components/alignui/input";
import { cn } from "@/utils/cn";

/**
 * Search plus filter controls above a DataTable (ADR-005). `children` are the
 * filters (selects, segmented controls); a Clear button shows while any is set.
 */
export function FilterBar({ search, onSearch, placeholder = "Search", active = 0, onClear, children, trailing, className }: {
  search: string;
  onSearch: (value: string) => void;
  placeholder?: string;
  /** How many filters (besides search) are set. */
  active?: number;
  onClear?: () => void;
  children?: ReactNode;
  trailing?: ReactNode;
  className?: string;
}) {
  return (
    <div role="search" className={cn("flex flex-wrap items-center gap-2", className)}>
      <Input.Root size="small" className="w-full sm:w-64">
        <Input.Wrapper>
          <Input.Icon as={RiSearch2Line} />
          <Input.Input type="search" aria-label={placeholder} placeholder={placeholder} value={search} onChange={(event) => onSearch(event.target.value)} />
        </Input.Wrapper>
      </Input.Root>
      {children}
      {(active > 0 || search) && onClear && (
        <button type="button" onClick={onClear}
          className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-label-sm text-text-sub-600 outline-none hover:bg-bg-weak-50 hover:text-text-strong-950 focus-visible:ring-2 focus-visible:ring-primary-base">
          <RiCloseLine className="size-4" aria-hidden="true" /> Clear{active > 0 ? ` (${active})` : ""}
        </button>
      )}
      {trailing && <div className="ml-auto flex items-center gap-2">{trailing}</div>}
    </div>
  );
}

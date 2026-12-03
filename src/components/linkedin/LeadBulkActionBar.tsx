"use client";

import { Button } from "@/components/linkedin/ui/button";
import { RiCloseLine, RiDeleteBinLine, RiLoader4Line } from "@remixicon/react";

export function LeadBulkActionBar({
  selectedCount,
  pageCount,
  totalCount,
  allPageSelected,
  allMatchingSelected,
  onSelectAllMatching,
  onClear,
  onDelete,
  deleting,
  selectingAll,
}: {
  selectedCount: number;
  pageCount: number;
  totalCount: number;
  allPageSelected: boolean;
  allMatchingSelected: boolean;
  onSelectAllMatching: () => void;
  onClear: () => void;
  onDelete: () => void;
  deleting: boolean;
  selectingAll?: boolean;
}) {
  const showSelectAllBanner =
    allPageSelected &&
    !allMatchingSelected &&
    totalCount > pageCount &&
    pageCount > 0;

  if (selectedCount === 0 && !showSelectAllBanner) return null;

  return (
    <div className="space-y-2 mb-3">
      {showSelectAllBanner && (
        <div className="rounded-lg border border-primary-light bg-primary-lighter px-4 py-2.5 text-sm text-primary-dark">
          All <span className="font-semibold">{pageCount}</span> leads on this page are selected.{" "}
          <button
            type="button"
            onClick={onSelectAllMatching}
            disabled={selectingAll || deleting}
            className="font-semibold text-primary-darker underline hover:text-primary-dark disabled:opacity-50"
          >
            {selectingAll ? "Selecting…" : `Select all ${totalCount} leads`}
          </button>
        </div>
      )}

      {selectedCount > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary-light bg-primary-lighter px-4 py-2.5">
          <p className="text-sm text-primary-dark">
            <span className="font-semibold">{selectedCount}</span> selected
            {allMatchingSelected ? (
              <span className="text-primary-darker"> (all matching)</span>
            ) : (
              selectedCount > pageCount && (
                <span className="text-primary-darker"> across pages</span>
              )
            )}
          </p>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={onClear} disabled={deleting || selectingAll} className="h-8">
              <RiCloseLine className="h-4 w-4" />
              Clear
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={onDelete}
              disabled={deleting || selectingAll}
              className="h-8 border-error-light text-error-dark hover:bg-error-lighter hover:text-error-dark"
            >
              {deleting ? <RiLoader4Line className="h-4 w-4 animate-spin" /> : <RiDeleteBinLine className="h-4 w-4" />}
              Delete selected
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

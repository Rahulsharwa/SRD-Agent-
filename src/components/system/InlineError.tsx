import { RiErrorWarningLine } from "@remixicon/react";
import type { ReactNode } from "react";
import { cn } from "@/utils/cn";

/**
 * A failure inside a form, card or panel: one line with an icon (never
 * colour alone) and an optional Retry. For a whole panel that failed to
 * load, use `ErrorState` from the Analytics kit instead.
 */
export function InlineError({ children, onRetry, className }: { children: ReactNode; onRetry?: () => void; className?: string }) {
  return (
    <div
      role="alert"
      className={cn("flex items-start gap-2 rounded-lg bg-error-lighter px-3 py-2 text-paragraph-sm text-error-dark ring-1 ring-inset ring-error-light", className)}
    >
      <RiErrorWarningLine className="mt-0.5 size-4 shrink-0 text-error-base" aria-hidden />
      <div className="min-w-0 flex-1 break-words">{children}</div>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="shrink-0 rounded text-label-xs text-error-dark underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-error-base"
        >
          Retry
        </button>
      )}
    </div>
  );
}

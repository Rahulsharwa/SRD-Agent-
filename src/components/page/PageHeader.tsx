import Link from "next/link";
import type { ReactNode } from "react";
import { RiArrowLeftSLine } from "@remixicon/react";

/**
 * The one page header, matching Analytics: an optional back link, the title
 * with an optional badge beside it, a one-line description or meta row, and
 * actions on the right (stacked under the title on narrow screens).
 */
export function PageHeader({
  title,
  description,
  back,
  badge,
  actions,
  stacked = false,
}: {
  title: ReactNode;
  description?: ReactNode;
  /** A detail page's way back to its list. */
  back?: { href: string; label: string };
  /** State that qualifies the page (a status badge), not the section. */
  badge?: ReactNode;
  actions?: ReactNode;
  /** Actions go under the title at every width — for a header in a narrow column. */
  stacked?: boolean;
}) {
  return (
    <header>
      {back && (
        <Link href={back.href} className="relative after:absolute after:-inset-y-1 after:inset-x-0 after:content-[''] -ml-1 mb-2 inline-flex items-center gap-0.5 rounded-md px-1 text-label-xs text-text-sub-600 outline-none transition hover:text-text-strong-950 focus-visible:ring-2 focus-visible:ring-primary-base">
          <RiArrowLeftSLine className="size-4" aria-hidden="true" />
          {back.label}
        </Link>
      )}
      <div className={stacked ? "flex flex-col gap-3" : "flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between"}>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="min-w-0 truncate text-title-h5 text-text-strong-950">{title}</h1>
            {badge}
          </div>
          {description && <div className="mt-1 max-w-2xl text-paragraph-sm text-text-sub-600">{description}</div>}
        </div>
        {/* Stacked, the actions row spans the column, so an action can push a group to the right edge (ml-auto). */}
        {actions && <div className={stacked ? "flex flex-wrap items-center gap-2" : "flex shrink-0 flex-wrap items-center gap-2 self-start"}>{actions}</div>}
      </div>
    </header>
  );
}

/** The page's outer padding and width, the same as Analytics. */
export function PageContainer({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`mx-auto w-full max-w-[1440px] px-4 py-5 sm:px-6 sm:py-6 lg:px-8 ${className}`}>{children}</div>;
}

import type { ReactNode } from "react";
import { RiBookOpenLine } from "@remixicon/react";

import * as Button from "@/components/alignui/button";
import { docsPageUrl, type DocsPage } from "@/lib/support";
import { cn } from "@/utils/cn";

/**
 * "How to connect": a link into the platform docs, opening in a new tab, put beside
 * every prompt that asks someone to connect an integration or an account.
 * `button` (default) is a secondary button for beside a Connect button;
 * `inline` is a text link for a sentence or a callout. Pass `page` for one of
 * DOCS_PAGES, or `href` for a URL that already is one (a catalog `guideUrl`).
 */
export function DocsLink({
  page,
  href,
  children = "How to connect",
  appearance = "button",
  size = "small",
  className,
}: ({ page: DocsPage; href?: never } | { href: string; page?: never }) & {
  children?: ReactNode;
  appearance?: "button" | "inline";
  /** The button's size, to match the button beside it. */
  size?: "xsmall" | "small";
  className?: string;
}) {
  const url = page ? docsPageUrl(page) : href;
  // No docs site configured (NEXT_PUBLIC_DOCS_URL): no link rather than a dead one.
  if (!url) return null;
  if (appearance === "inline") {
    return (
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className={cn("inline-flex items-center gap-1 font-medium text-primary-base underline-offset-2 hover:underline", className)}
      >
        <RiBookOpenLine className="size-3.5 shrink-0" aria-hidden="true" />
        {children}
      </a>
    );
  }
  return (
    <Button.Root asChild variant="neutral" mode="stroke" size={size} className={className}>
      <a href={url} target="_blank" rel="noopener noreferrer">
        <Button.Icon as={RiBookOpenLine} />
        {children}
      </a>
    </Button.Root>
  );
}

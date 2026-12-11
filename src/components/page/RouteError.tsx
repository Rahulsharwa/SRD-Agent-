"use client";

import Link from "next/link";
import { useEffect } from "react";
import { RiErrorWarningLine } from "@remixicon/react";

import * as Button from "@/components/alignui/button";
import { Frame, FramePanel } from "@/components/analytics/kit/Frame";
import { EmptyState } from "@/components/page/EmptyState";
import { PageContainer } from "@/components/page/PageHeader";

/**
 * What a route's `error.tsx` renders when the page threw: says plainly that
 * this page failed (the rest of the app still works), offers Try again
 * (re-renders the segment) and a way out. The reference code is shown so a
 * report can be matched to the server log; the message itself only in dev,
 * since production replaces server error messages anyway.
 */
export function RouteError({
  error,
  reset,
  home = { href: "/analytics", label: "Go to Analytics" },
  bare = false,
}: {
  error: Error & { digest?: string };
  reset: () => void;
  home?: { href: string; label: string };
  /** Inside a layout that already pads the page (Settings), skip PageContainer. */
  bare?: boolean;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  const detail = process.env.NODE_ENV === "development" ? error.message : null;
  const body = (
      <Frame>
        <FramePanel>
          <div role="alert">
            <EmptyState
              icon={RiErrorWarningLine}
              title="This page didn't load"
              description={
                <>
                  Something went wrong while loading it. The rest of the app still works: try again, or carry on elsewhere.
                  {detail && <span className="mt-2 block font-mono text-paragraph-xs text-text-soft-400">{detail}</span>}
                  {error.digest && <span className="mt-2 block text-paragraph-xs text-text-soft-400">Reference: {error.digest}</span>}
                </>
              }
              action={
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button.Root variant="primary" mode="filled" size="small" onClick={reset}>
                    Try again
                  </Button.Root>
                  <Button.Root asChild variant="neutral" mode="stroke" size="small">
                    <Link href={home.href}>{home.label}</Link>
                  </Button.Root>
                </div>
              }
            />
          </div>
        </FramePanel>
      </Frame>
  );
  return bare ? body : <PageContainer>{body}</PageContainer>;
}

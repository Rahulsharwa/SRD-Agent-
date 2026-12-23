"use client";

import type { ReactNode } from "react";

import { cn } from "@/utils/cn";

/**
 * The pieces a chat-style thread (LinkedIn, WhatsApp) is drawn from, and the
 * composer both use. Outbound messages sit on a light tint of the brand blue,
 * inbound on the soft grey surface — direction is clear without a wall of
 * solid colour, and both surfaces re-tone in dark mode.
 */

/** Rough "is this long" test: characters, or lines for short-lined text. */
export function isLongText(text: string, maxChars = 480, maxLines = 9): boolean {
  return text.length > maxChars || text.split("\n").length > maxLines;
}

/** The dock the composer sits in, pinned under the thread. */
export function ComposerDock({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("shrink-0 space-y-2 border-t border-stroke-soft-200 bg-bg-white-0 px-3 py-3 sm:px-5", className)}>{children}</div>;
}

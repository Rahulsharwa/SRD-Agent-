"use client";

import { createContext, useContext } from "react";
import { AiUnavailable } from "@/components/ai/Ai";
import type { AiGap } from "@/lib/outreach/intelligence/readiness";

/** What stops this campaign's AI (null: nothing), set once by the builder for every step. */
export const AiGapContext = createContext<{ gap: AiGap | null; canManage: boolean }>({ gap: null, canManage: true });

/** The builder's AI notice: names the campaign's actual gap and its fix. */
export function BuilderAiUnavailable({ className }: { className?: string }) {
  const { gap, canManage } = useContext(AiGapContext);
  return <AiUnavailable className={className} gap={gap} canManage={canManage} />;
}

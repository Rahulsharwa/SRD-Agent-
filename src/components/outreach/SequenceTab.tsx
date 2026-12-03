"use client";

import SequenceComposer from "./SequenceComposer";
import type { SequenceStep } from "@/lib/outreach/schema";

export default function SequenceTab({
  campaignId,
  initialSequence,
  emailitDrafting,
  onSaved,
}: {
  campaignId: string;
  initialSequence: SequenceStep[];
  emailitDrafting?: boolean;
  onSaved?: (sequence: SequenceStep[]) => void;
}) {
  return <SequenceComposer campaignId={campaignId} initialSequence={initialSequence} emailitDrafting={emailitDrafting} onSaved={onSaved} />;
}

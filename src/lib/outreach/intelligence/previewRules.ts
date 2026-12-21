/**
 * The V2 Preview's rules, pure (no database), so they are tested and shared:
 * which leads a Preview may write samples for, and a lead's status from its
 * step marks. A Preview is a sample to judge the campaign by — never the
 * email that sends (personalization.ts, purpose "preview").
 */

/** How many leads one Preview may write samples for. */
export const PREVIEW_LIMIT = 10;

export const SEQUENCE_STATUSES = ["not_previewed", "writing", "previewed", "problem"] as const;
export type SequenceStatus = (typeof SEQUENCE_STATUSES)[number];
/** One step's mark: `sample` is a preview written; `held` means the writer declined (a person decides). */
export type StepMark = "missing" | "generating" | "sample" | "held" | "failed" | "sent";

/** Why a Preview of these leads is refused, or null: chosen leads only, at most PREVIEW_LIMIT, no repeats. */
export function previewSelectionProblem(leadIds: readonly string[] | undefined): string | null {
  if (!leadIds?.length) return "Choose the leads to preview.";
  if (new Set(leadIds).size > PREVIEW_LIMIT) return `Preview at most ${PREVIEW_LIMIT} leads at a time.`;
  return null;
}

/** The lead's status from its marks (the SQL in sequencePreview.ts says the same). */
export function sequenceStatus(marks: readonly StepMark[], holdReason: string | null): SequenceStatus {
  if (marks.includes("generating")) return "writing";
  if (marks.includes("failed") || marks.includes("held") || holdReason === "not_eligible") return "problem";
  if (marks.includes("sample") && marks.every((mark) => mark === "sample" || mark === "sent")) return "previewed";
  return "not_previewed";
}

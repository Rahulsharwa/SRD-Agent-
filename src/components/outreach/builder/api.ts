import type { AiStep, Brief, CampaignIntelligence, DraftRecord } from "@/lib/outreach/intelligence/types";
import type { LaunchCheck } from "@/lib/outreach/launch/checks";

/** Client-side shapes of the AI campaign builder's API (ADR-005 §6). Plain module: the server page imports values from it too. */

/** The builder's steps, in order (also read by the server page to resolve ?step=). */
export const BUILDER_STEPS = [
  { id: "setup", label: "Setup", hint: "Name, sender and approval" },
  { id: "audience", label: "Audience", hint: "Choose who to contact" },
  { id: "brief", label: "Brief", hint: "AI-suggested strategy" },
  { id: "sequence", label: "Sequence", hint: "Steps and AI instructions" },
  { id: "preview", label: "Preview", hint: "Every lead's own email" },
  { id: "review", label: "Review & launch", hint: "Readiness and launch" },
] as const;
export type BuilderStepId = (typeof BUILDER_STEPS)[number]["id"];

export type Strategy = CampaignIntelligence;
export type DraftState = "missing" | "generating" | "ready" | "approved" | "needs_review" | "failed" | "sent";
export type HoldReason = "not_eligible" | "agents_not_ready" | "awaiting_approval" | "generation_failed" | "needs_review"
  // V2 campaigns (send path holds; the stage is never sent in a catch-up burst).
  | "schedule_missed" | "date_missing" | "research_pending" | "preview_only";

export type DraftRow = {
  leadId: string; name: string | null; email: string | null; company: string | null; title: string | null;
  holdReason: HoldReason | null; currentStep: number; sequenceStatus: string;
  draftId: string | null; subject: string | null; model: string | null; generatedAt: string | null; approvedAt: string | null;
  stale: boolean; cost: number | null; state: DraftState;
};
export type DraftList = { rows: DraftRow[]; total: number; page: number; pageSize: number; step: number; counts: Partial<Record<DraftState, number>>;
  mode: Strategy["mode"]; revision: number; approved: boolean };

export type Evidence = { facts: { id: string; text: string }[]; approvedResearch: boolean; sourceRowId?: number };
export type LeadPreview = {
  draft: DraftRecord | null; html: string | null; ready: boolean; eligible: boolean; sent: boolean; history: DraftRecord[];
  evidence: Evidence; stale: boolean; generating: boolean; failures: number; lastError: string | null; holdReason: HoldReason | null;
  mode: Strategy["mode"]; approvedStrategy: boolean;
  lead: { id: string; name: string | null; email: string | null; title: string | null; company: string | null };
};

/** V2 Preview, by lead (route GET ?sequences= / ?sequence=): sample emails only, never the ones that send. */
export type SequenceStatus = "not_previewed" | "writing" | "previewed" | "problem";
export type StepMark = "missing" | "generating" | "sample" | "held" | "failed" | "sent";
export type SequenceRow = { leadId: string; name: string | null; email: string | null; company: string | null; title: string | null;
  holdReason: HoldReason | null; currentStep: number; marks: StepMark[]; status: SequenceStatus };
export type SequenceList = { rows: SequenceRow[]; total: number; page: number; pageSize: number; steps: number;
  counts: Partial<Record<SequenceStatus, number>>; mode: Strategy["mode"]; approved: boolean };
export type SequenceEmail = {
  step: number; angle: string; plannedAt: string | null; sent: boolean; html: string | null;
  draft: { id: string; subject: string; body: string; status: string; editedBy: string | null; generatedAt: string; model: string | null;
    agentPromptVersion: number | null; warnings: string[];
    /** Written for this strategy from older inputs (prompt, model or research changed): shown, but preview again for a current one. */
    outdated: boolean } | null;
  why: { approach: string | null; whyThisEmail: string | null; newValue: string | null; techniques: { id: string; name: string; excerpt: string | null }[] } | null;
  generating: boolean; failures: number; lastError: string | null; held: string | null;
};
export type LeadSequence = {
  lead: { id: string; name: string | null; email: string | null; title: string | null; company: string | null; holdReason: HoldReason | null; currentStep: number };
  facts: { id: string; text: string; sources: { label: string; url: string | null }[] }[];
  researchVerified: boolean; eligible: boolean; ready: boolean; mode: Strategy["mode"]; approvedStrategy: boolean;
  researchHeld: string | null; emails: SequenceEmail[];
};
export const SEQUENCE_STATUS_LABEL: Record<SequenceStatus, string> = {
  not_previewed: "Not previewed", writing: "Writing", previewed: "Previewed", problem: "Problem",
};
export const SEQUENCE_STATUS_COLOR: Record<SequenceStatus, "gray" | "purple" | "orange" | "green" | "red"> = {
  not_previewed: "gray", writing: "purple", previewed: "green", problem: "red",
};
export const MARK_LABEL: Record<StepMark, string> = {
  missing: "not previewed", generating: "writing", sample: "sample written", held: "held", failed: "problem", sent: "sent",
};
/** Leads one Preview may write samples for (a pure, import-free module, safe in the browser). */
export { PREVIEW_LIMIT } from "@/lib/outreach/intelligence/previewRules";

export type Suggestion = { brief: Brief; steps: AiStep[]; basis: {
  sampleLeadIds: string[]; model: string | null; agentPromptVersion: number | null; profileVersion: number | null; taskPromptVersion: number | null;
  audienceSummary: { total: number; linkedToResearch: number; titles: { value: string; count: number }[]; companies: { value: string; count: number }[] };
} };

export type Review = {
  revision: number; ready: number; review: number; total: number; estimated: boolean; mode: Strategy["mode"];
  exclusions: { invalid: number; suppressed: number; permission: number; evidence: number; approval: number };
  /** The launch gate's checks (src/lib/outreach/launch/checks.ts), each with where it is fixed; `blockers` is their messages. */
  checks: LaunchCheck[]; blockers: string[]; estimate: number | null; usage: { tokens: number; cost: number };
  holds: Partial<Record<HoldReason, number>>; forecast: { steps: number; perDay: number; emails: number; days: number | null };
  provider: "emailit" | "gmail"; senderChosen: boolean; testMode: boolean;
  mailboxes: { email: string; provider: string; dailySendLimit: number; workingHours: { timezone: string } }[];
};

export type BulkResult = { requested: number; applied: number; skipped: { reason: string; count: number }[] };

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function api<T>(path: string, init?: { method?: string; body?: unknown; signal?: AbortSignal }): Promise<T> {
  const response = await fetch(path, {
    method: init?.method ?? (init?.body ? "POST" : "GET"), signal: init?.signal, cache: "no-store",
    ...(init?.body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(init.body) } : {}),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(typeof data.error === "string" ? data.error : `Request failed (${response.status})`, response.status);
  return data as T;
}

export const HOLD_LABEL: Record<HoldReason, string> = {
  not_eligible: "Not eligible", agents_not_ready: "AI setup incomplete", awaiting_approval: "Awaiting approval",
  generation_failed: "Retrying generation", needs_review: "Needs review",
  schedule_missed: "Schedule window missed", date_missing: "Date missing", research_pending: "Researching", preview_only: "Preview only",
};
export const STATE_LABEL: Record<DraftState, string> = {
  missing: "Not written", generating: "Writing…", ready: "Ready to review", approved: "Approved", needs_review: "Needs review", failed: "Failed", sent: "Sent",
};
export const STATE_COLOR: Record<DraftState, "gray" | "blue" | "green" | "orange" | "red" | "purple"> = {
  missing: "gray", generating: "purple", ready: "blue", approved: "green", needs_review: "orange", failed: "red", sent: "gray",
};

export const BRIEF_FIELDS = [
  { key: "objective", label: "Campaign objective", hint: "What a successful reply looks like." },
  { key: "audience", label: "Ideal customer profile", hint: "Who these leads are and why they fit." },
  { key: "positioning", label: "Service and positioning", hint: "What you offer them, in their terms." },
  { key: "claims", label: "Approved claims and evidence", hint: "Facts the AI may state about you. Nothing else is claimed." },
] as const;
export const STEP_FIELDS = [
  { key: "objective", label: "Objective", rows: 2 },
  { key: "approach", label: "Sales approach", rows: 2 },
  { key: "subjectInstructions", label: "Subject line instructions", rows: 2 },
  { key: "bodyInstructions", label: "Email body instructions", rows: 4 },
  { key: "cta", label: "Call to action", rows: 2 },
  { key: "stopConditions", label: "Stop conditions", rows: 2 },
] as const;

export const emptyBrief: Brief = { objective: "", audience: "", positioning: "", claims: "", instructions: "" };
export const emptyStep: AiStep = { objective: "", approach: "", subjectInstructions: "", bodyInstructions: "", cta: "", waitDays: 3, stopConditions: "" };

/** What still blocks saving a strategy version (the server's zod rules, in words). */
export function strategyGaps(brief: Brief, steps: AiStep[]) {
  const gaps: string[] = [];
  for (const field of BRIEF_FIELDS) if (!brief[field.key].trim()) gaps.push(field.label);
  if (!steps.length) gaps.push("At least one sequence step");
  steps.forEach((step, index) => {
    if (STEP_FIELDS.some((field) => !step[field.key].trim())) gaps.push(`Step ${index + 1} instructions`);
  });
  return gaps;
}

/** A server bulk job (ADR-006 §8), as GET /generation-jobs returns it. */
export type GenerationJob = {
  id: string; campaignId: string; kind: "generate" | "research" | "preview"; status: "queued" | "running" | "cancelling" | "cancelled" | "completed" | "failed";
  steps: number[]; concurrency: number; total: number; finished: number; retryAt: string | null; lastError: string | null;
  counts: { pending: number; running: number; done: number; review: number; failed: number; skipped: number };
  errors: { leadId: string; step: number; status: string; error: string | null }[];
  createdAt: string; startedAt: string | null; finishedAt: string | null;
};
export const JOB_ACTIVE: GenerationJob["status"][] = ["queued", "running", "cancelling"];

/** What the build page server-renders for Preview (ADR-006 §9). */
export type InitialPreview = { drafts: DraftList; lead: LeadPreview | null; jobs: GenerationJob[] };

/**
 * Lead previews seen in this tab, by URL: reopening a lead (J/K back and forth) shows it at once
 * and refreshes it in place. Prefetched neighbours land here too.
 */
export const previewCache = new Map<string, LeadPreview>();
export const previewUrl = (campaignId: string, leadId: string, step: number) => `/api/outreach/campaigns/${campaignId}/intelligence?lead=${leadId}&step=${step}`;
export function prefetchPreview(campaignId: string, leadId: string, step: number) {
  const url = previewUrl(campaignId, leadId, step);
  if (previewCache.has(url)) return;
  void fetch(url, { headers: { Accept: "application/json" } }).then(async (response) => {
    if (response.ok) previewCache.set(url, await response.json() as LeadPreview);
  }).catch(() => undefined);
}

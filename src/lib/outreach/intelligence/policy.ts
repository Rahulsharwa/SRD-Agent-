import { isIP } from "node:net";
import { createHash } from "node:crypto";
import { draftText, type CampaignIntelligence, type PersonalizedDraft } from "./types";
import { renderEmailHtml, validateEmailHtml } from "@/lib/initial-outreach/content";

export function draftFingerprint(context: unknown) {
  const canonical = JSON.stringify(context, (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export function currentDraft(drafts: PersonalizedDraft[] | null, step: number, key: string) {
  return drafts?.find((draft) => draft.step === step && draft.cacheKey === key) ?? null;
}

/**
 * D3 (ADR-005): automatic mode sends only emails grounded in verified research
 * that they cite. An email written from unverified research, or citing none of
 * it, waits for a person (needs_review) in every mode where it would otherwise
 * send unseen. Manual mode reviews every email anyway.
 */
export function writtenDraftStatus(mode: CampaignIntelligence["mode"], approvedResearch: boolean, cited: number): "ready" | "needs_review" {
  return mode === "automatic" && !(approvedResearch && cited > 0) ? "needs_review" : "ready";
}

export function canSendPersonalized(strategy: CampaignIntelligence, draft: PersonalizedDraft | null) {
  return Boolean(strategy.approvedAt && draft && (strategy.mode === "automatic" || draft.approvedAt));
}

/**
 * A model's email body with harmless Markdown turned into plain text: "- "
 * and "* " list markers become "• " (the writing system asks for 2-3 bullets,
 * and checkedText refuses Markdown list markers, so "•" is the one bullet both
 * accept), heading/quote marks are dropped (the line itself stays), **bold**
 * and __bold__ unwrapped, code fences removed. Links are left alone on
 * purpose: checkedText still refuses them.
 */
export function plainEmailBody(body: string) {
  return body
    .replace(/^[ \t]*`{3}.*$\n?/gm, "")
    .replace(/^[ \t]*[-*•][ \t]+/gm, "• ")
    .replace(/^[ \t]*(?:#{1,6}|>)[ \t]+/gm, "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1");
}

export function checkedText(value: unknown) {
  const draft = draftText.parse(value);
  if (/\bhttps?:\/\//i.test(draft.body) || /\{[{%#]/.test(draft.body + draft.subject)) throw new Error("Remove links and template expressions from the draft.");
  const html = renderEmailHtml(draft.body);
  validateEmailHtml({ subject: draft.subject, Body_Text: draft.body, Body_HTML: html, personalization_summary: "",
    recommended_sales_angle: "", quality_score: 0 });
  return draft;
}

export function updateDraftHistory(drafts: PersonalizedDraft[] | null, next: PersonalizedDraft) {
  return [next, ...(drafts ?? []).filter((draft) => draft.step !== next.step),
    ...(drafts ?? []).filter((draft) => draft.step === next.step && draft.id !== next.id).slice(0, 5)];
}

export function hasPublicHttpsOrigin(value: string | null) {
  try {
    const url = new URL(value ?? "");
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    return url.protocol === "https:" && !url.username && !url.password &&
      !isIP(host) && !host.startsWith("[") && host.includes(".") &&
      !/\.(localhost|local|internal)$/.test(host);
  } catch {
    return false;
  }
}

/** Automatic generation tries a lead's step this many times per cache key, then waits for a person (ADR-005). */
export const MAX_AUTOMATIC_ATTEMPTS = 3;
const RETRY_MINUTES = [1, 5, 30];
/** When automatic generation may try again after `attempts` failures; null once it is a person's turn. */
export function nextAttemptAt(attempts: number, now = new Date()) {
  if (attempts >= MAX_AUTOMATIC_ATTEMPTS) return null;
  return new Date(now.getTime() + RETRY_MINUTES[Math.min(Math.max(attempts - 1, 0), RETRY_MINUTES.length - 1)] * 60_000);
}

export type HoldReason = "not_eligible" | "agents_not_ready" | "awaiting_approval" | "generation_failed" | "needs_review"
  // V2 campaigns (send path holds; the stage is never sent in a catch-up burst).
  | "schedule_missed" | "date_missing" | "research_pending" | "preview_only";
/**
 * Why a send of an AI step cannot go ahead, or "generate" when automatic mode
 * may write it now, or null when the current draft may be sent. There is no
 * template fallback: anything but null holds the lead.
 */
export function sendDecision(input: {
  strategy: CampaignIntelligence; eligible: boolean; ready: boolean; draft: PersonalizedDraft | null;
  failures: number; retryAt: Date | null; now?: Date;
}): HoldReason | "generate" | null {
  if (!input.eligible) return "not_eligible";
  if (!input.ready || !input.strategy.approvedAt) return "agents_not_ready";
  if (input.draft) return canSendPersonalized(input.strategy, input.draft) ? null : "awaiting_approval";
  if (input.strategy.mode === "manual") return "awaiting_approval";
  if (input.failures >= MAX_AUTOMATIC_ATTEMPTS) return "needs_review";
  if (input.retryAt && input.retryAt > (input.now ?? new Date())) return "generation_failed";
  return "generate";
}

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

export function canSendPersonalized(strategy: CampaignIntelligence, draft: PersonalizedDraft | null) {
  return Boolean(strategy.approvedAt && draft && (strategy.mode === "automatic" || draft.approvedAt));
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

import { renderV2EmailHtml } from "../v2/html";
import "server-only";

import { renderEmailHtml } from "@/lib/initial-outreach/content";
import { personalizationContext } from "./personalization";
import { shownError } from "./errors";

/** One lead's preview for one step: what the builder shows (route GET ?lead=, and the server-rendered first preview, ADR-006 §9). */
export async function leadPreviewPayload(campaignId: string, leadId: string, step: number) {
  const context = await personalizationContext(campaignId, leadId, step);
  // V2: a preview-only draft is shown (never sent), and the HTML is the Emailit rendering of Body_Text.
  const draft = context.draft ?? context.v2?.previewDraft ?? null;
  const html = !draft ? null : context.v2 ? renderV2EmailHtml(draft.body) : renderEmailHtml(draft.body);
  const v2 = context.v2 && { mode: context.v2.mode, timing: context.v2.timing, researchReady: context.v2.research_ready,
    researchStatus: context.v2.research?.status ?? null, declined: context.v2.declined?.lastError ?? null };
  return { draft, html, v2, ready: context.ready,
    eligible: context.eligible, evidence: context.evidence, sent: context.lead.currentStep >= step, history: context.versions,
    stale: context.stale, generating: context.generating, failures: context.failures, lastError: shownError(context.lastError),
    holdReason: context.lead.holdReason, mode: context.strategy.mode, approvedStrategy: Boolean(context.strategy.approvedAt),
    lead: { id: context.lead.id, name: context.person.fullName, email: context.person.email, title: context.person.title, company: context.company?.name ?? null } };
}

import "server-only";

import { renderEmailHtml } from "@/lib/initial-outreach/content";
import { personalizationContext } from "./personalization";

/** One lead's preview for one step: what the builder shows (route GET ?lead=, and the server-rendered first preview, ADR-006 §9). */
export async function leadPreviewPayload(campaignId: string, leadId: string, step: number) {
  const context = await personalizationContext(campaignId, leadId, step);
  return { draft: context.draft, html: context.draft ? renderEmailHtml(context.draft.body) : null, ready: context.ready,
    eligible: context.eligible, evidence: context.evidence, sent: context.lead.currentStep >= step, history: context.versions,
    stale: context.stale, generating: context.generating, failures: context.failures, lastError: context.lastError,
    holdReason: context.lead.holdReason, mode: context.strategy.mode, approvedStrategy: Boolean(context.strategy.approvedAt),
    lead: { id: context.lead.id, name: context.person.fullName, email: context.person.email, title: context.person.title, company: context.company?.name ?? null } };
}

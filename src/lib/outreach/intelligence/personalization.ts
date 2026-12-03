import { crmConversations, crmConversationMessages } from "@/lib/crm/schema";
import { withApiUsage } from "@/lib/api-usage/track";
import "server-only";

import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { companies, people } from "@/lib/leads/schema";
import { inOrg, currentOrganizationId } from "@/lib/tenancy/scope";
import { currentPublishedPrompt } from "@/lib/agent-prompts/store";
import { approvedOrganizationProfile } from "@/lib/organization-intelligence/store";
import { agentModelSettings } from "@/lib/agent-models/store";
import { prepareLeadAgent } from "@/lib/imported-leads/model";
import { initialOutreachContext, researchIsApproved } from "@/lib/initial-outreach/drafts";
import { leadEligibility } from "@/lib/imported-leads/activity";
import { reportFields } from "@/lib/imported-leads/config";
import { isPersonDoNotContact } from "@/lib/crm/policies";
import { isSuppressed } from "../suppression";
import { outreachCampaigns, outreachEmails, outreachLeads } from "../schema";
import { canSendPersonalized, checkedText, currentDraft, draftFingerprint, updateDraftHistory } from "./policy";
import { draftText, type PersonalizedDraft } from "./types";
import { IntelligenceError } from "./errors";

type Person = typeof people.$inferSelect;
type Company = typeof companies.$inferSelect;
const reference = z.object({ tableRef: z.string().regex(/^[a-f0-9]{64}$/), rowId: z.number().int().positive() });
export type Evidence = { facts: { id: string; text: string }[]; approvedResearch: boolean; sourceRowId?: number; verifiedRecipient: boolean; suppressed: boolean; digest: string | null };

export async function leadEvidence(person: Person, company: Company | null): Promise<Evidence> {
  const facts = [
    { id: "contact-name", text: person.fullName ?? "" },
    { id: "contact-role", text: person.title ?? "" },
    { id: "contact-company", text: company?.name ?? "" },
    { id: "contact-company-domain", text: company?.domain ?? "" },
  ].filter((fact) => fact.text);
  const link = reference.safeParse(person.raw.campaignBaserow);
  if (!link.success) return { facts, approvedResearch: false, verifiedRecipient: false, suppressed: false, digest: null };
  const context = await initialOutreachContext(link.data.rowId, link.data.tableRef);
  if (context.lead.fields.Email?.trim().toLowerCase() !== person.email?.trim().toLowerCase()) {
    throw new IntelligenceError("The email in the source CRM changed. Review the contact before continuing.");
  }
  const [approvedResearch, eligibility] = await Promise.all([researchIsApproved(context.key, context.digest), leadEligibility(context.lead, context.connection)]);
  if (approvedResearch) {
    for (const field of reportFields) {
      const text = context.lead.fields[field]?.trim();
      if (text) facts.push({ id: field, text: text.slice(0, 2500) });
    }
  }
  return { facts, approvedResearch, sourceRowId: context.lead.id, verifiedRecipient: !eligibility.reasons.some((reason) => reason.includes("must pass verification")),
    suppressed: eligibility.suppressed, digest: context.digest };
}

export async function personalizationContext(campaignId: string, enrollmentId: string, step: number) {
  const [row] = await db.select({ campaign: outreachCampaigns, lead: outreachLeads, person: people, company: companies })
    .from(outreachLeads).innerJoin(outreachCampaigns, and(inOrg(outreachCampaigns), eq(outreachLeads.campaignId, outreachCampaigns.id)))
    .innerJoin(people, and(inOrg(people), eq(outreachLeads.personId, people.id)))
    .leftJoin(companies, and(inOrg(companies), eq(people.companyId, companies.id)))
    .where(and(eq(outreachCampaigns.id, campaignId), eq(outreachLeads.id, enrollmentId)));
  const strategy = row?.campaign.intelligence;
  if (!row || !strategy || !strategy.steps[step - 1]) throw new IntelligenceError("Personalized campaign step unavailable.", 404);
  const agent: "outreach" | "followUp" = step === 1 ? "outreach" : "followUp";
  const [evidence, prompt, profile, model, history, interactions, suppressed, doNotContact] = await Promise.all([
    leadEvidence(row.person, row.company), currentPublishedPrompt(agent), approvedOrganizationProfile(), agentModelSettings(agent),
    db.select({ step: outreachEmails.stepNumber, subject: outreachEmails.subject, body: outreachEmails.body })
      .from(outreachEmails).where(and(eq(outreachEmails.leadId, row.lead.id), eq(outreachEmails.status, "sent")))
      .orderBy(desc(outreachEmails.stepNumber)).limit(8),
    db.select({ subject: crmConversationMessages.subject, body: sql<string>`left(${crmConversationMessages.bodyText}, 900)`,
      direction: crmConversationMessages.direction, date: crmConversationMessages.sentAt })
      .from(crmConversationMessages).innerJoin(crmConversations, and(inOrg(crmConversations), eq(crmConversations.id, crmConversationMessages.conversationId)))
      .where(eq(crmConversations.personId, row.person.id)).orderBy(desc(crmConversationMessages.sentAt), desc(crmConversationMessages.id)).limit(8),
    row.person.email ? isSuppressed(row.person.email) : true,
    isPersonDoNotContact(db, row.person.id),
  ]);
  const key = draftFingerprint({ campaignId, enrollmentId, step, revision: strategy.revision,
    email: row.person.email, evidence, history, interactions, prompt: prompt?.version, organization: profile?.version, model });
  return { ...row, strategy, agent, step, evidence, history, interactions, key, ready: Boolean(prompt && profile),
    eligible: Boolean(row.person.email && z.email().safeParse(row.person.email).success && !suppressed && !doNotContact && !evidence.suppressed
      && (!evidence.digest || evidence.verifiedRecipient) && evidence.facts.length),
    draft: currentDraft(row.lead.personalizedDrafts, step, key) };
}
type Context = Awaited<ReturnType<typeof personalizationContext>>;

const aiDraft = draftText.extend({ evidence: z.array(z.string().max(100)).min(1).max(12) });
const partSchema = {
  subject: aiDraft.pick({ subject: true, evidence: true }),
  body: aiDraft.pick({ body: true, evidence: true }),
} as const;

export async function generatePersonalized(context: Context, part: "all" | "subject" | "body", organization: string, signal: AbortSignal, force = false) {
  if (context.draft && !force && part === "all") return context.draft;
  if (!context.eligible || !context.ready) throw new IntelligenceError("Check recipient eligibility, the published agent prompt and the approved organization profile.");
  if (part !== "all" && !context.draft) throw new IntelligenceError("Generate a complete current draft before regenerating one part.");
  const run = await prepareLeadAgent(context.agent, organization, context.person.id, signal);
  const schema = part === "all" ? aiDraft : partSchema[part];
  const facts = new Set(context.evidence.facts.map((fact) => fact.id));
  const result = await withApiUsage({ campaignId: context.campaign.id }, () => run((infer) => infer({
    schema: schema as z.ZodType<{ subject?: string; body?: string; evidence: string[] }>,
    tool: "submit_personalized_campaign_email",
    instructions: `Write only the requested content. Make at least one concrete connection to a supplied lead fact and list its exact evidence ID. A missing fact is unknown, not a reason to guess. Avoid repeating past messages, fake familiarity, claims about the recipient’s needs, or unverified claims about the sender. Use plain text without links and leave out signatures and unsubscribe text. Keep the unchanged field intact when given.`,
    input: { part, facts: context.evidence.facts, strategy: context.strategy.brief, step: context.strategy.steps[context.step - 1],
      priorInteractions: context.interactions, pastEmails: context.history.map((item) => ({ ...item, body: (item.body ?? "").slice(0, 900) })), existing: context.draft && {
        subject: context.draft.subject, body: context.draft.body,
      } },
    validate: (output) => {
      if (output.evidence.some((id) => !facts.has(id))) throw new Error("Unknown evidence ID.");
      const candidate = checkedText({ subject: output.subject ?? context.draft?.subject, body: output.body ?? context.draft?.body });
      if (context.history.some((item) => (item.body ?? "").trim().replace(/\s+/g, " ") === candidate.body.trim().replace(/\s+/g, " "))) {
        throw new Error("The new draft repeats a previously sent body.");
      }
    },
  })));
  const content = checkedText({ subject: result.subject ?? context.draft?.subject, body: result.body ?? context.draft?.body });
  return savePersonalized(context, content, [...new Set(result.evidence)], force || part !== "all");
}

export async function savePersonalized(context: Context, content: unknown, evidence: string[], replace: boolean) {
  const text = checkedText(content);
  const fresh = await personalizationContext(context.campaign.id, context.lead.id, context.step);
  if (fresh.key !== context.key || !fresh.eligible) throw new IntelligenceError("The contact or strategy changed. Refresh the preview.");
  const next: PersonalizedDraft = { ...text, id: randomUUID(), cacheKey: context.key, step: context.step,
    generatedAt: new Date().toISOString(), approvedAt: null, approvedBy: null, evidence };
  return changeDraft(fresh, (versions) => {
    const latest = currentDraft(versions, context.step, context.key);
    if (latest && !replace) return { saved: latest, versions };
    if (replace && latest?.id !== context.draft?.id) throw new IntelligenceError("A newer draft is available. Reload before editing.");
    return { saved: next, versions: updateDraftHistory(versions, next) };
  });
}

async function changeDraft(context: Context, update: (versions: PersonalizedDraft[]) => { saved: PersonalizedDraft; versions: PersonalizedDraft[] }) {
  return db.transaction(async (tx) => {
    const [lockedCampaign] = await tx.select({ strategy: outreachCampaigns.intelligence })
      .from(outreachCampaigns).where(and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, context.campaign.id))).for("update");
    if (lockedCampaign?.strategy?.revision !== context.strategy.revision) throw new IntelligenceError("The strategy changed.");
    const scope = and(eq(outreachLeads.id, context.lead.id), eq(outreachLeads.campaignId, context.campaign.id));
    const [lead] = await tx.select({ drafts: outreachLeads.personalizedDrafts, step: outreachLeads.currentStep }).from(outreachLeads).where(scope).for("update");
    if (!lead || context.step <= lead.step) throw new IntelligenceError("That step has already been sent.");
    const result = update(lead.drafts ?? []);
    await tx.update(outreachLeads).set({ personalizedDrafts: result.versions }).where(scope);
    return result.saved;
  });
}

export async function approvePersonalized(context: Context, id: string, actor: string) {
  if (!context.strategy.approvedAt || !context.eligible) throw new IntelligenceError("Approve the strategy and check the recipient first.");
  return changeDraft(context, (versions) => {
    const draft = currentDraft(versions, context.step, context.key);
    if (!draft || draft.id !== id) throw new IntelligenceError("Review the latest current email.");
    const saved = { ...draft, approvedAt: new Date().toISOString(), approvedBy: actor };
    return { saved, versions: versions.map((item) => item.id === draft.id ? saved : item) };
  });
}

export async function draftForCampaignSend(context: Context) {
  if (!context.strategy.approvedAt || !context.eligible || !context.ready) return null;
  const draft = context.draft ?? (context.strategy.mode === "automatic"
    ? await generatePersonalized(context, "all", currentOrganizationId(), AbortSignal.timeout(55000)) : null);
  return canSendPersonalized(context.strategy, draft) ? draft : null;
}

/** Used in the final provider gate to reject a draft that was replaced after the send claim. */
export function draftStillCurrent(id: string, step: number, revision: number, manual: boolean) {
  return sql<boolean>`exists (
    select 1 from outreach_campaigns c cross join lateral jsonb_array_elements(${outreachLeads.personalizedDrafts}) with ordinality as d(draft, position)
    where c.id = ${outreachLeads.campaignId} and c.organization_id = ${currentOrganizationId()} and c.status = 'active'
      and c.intelligence->>'revision' = ${String(revision)} and c.intelligence->>'approvedAt' is not null
      and d.draft->>'id' = ${id} and d.draft->>'step' = ${String(step)}
      and (not ${manual} or d.draft->>'approvedAt' is not null)
      and not exists (select 1 from jsonb_array_elements(${outreachLeads.personalizedDrafts}) with ordinality as prior(draft, position)
        where prior.position < d.position and prior.draft->>'step' = ${String(step)})
  )`;
}

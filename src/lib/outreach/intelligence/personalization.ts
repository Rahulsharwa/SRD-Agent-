import { crmConversations, crmConversationMessages } from "@/lib/crm/schema";
import { withApiUsage } from "@/lib/api-usage/track";
import "server-only";

import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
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
import { outreachCampaignRevisions, outreachCampaigns, outreachEmailDrafts, outreachEmails, outreachLeads, type OutreachHoldReason } from "../schema";
import { effectiveRevision, effectiveRevisionSql } from "../revisions";
import { canSendPersonalized, checkedText, plainEmailBody, draftFingerprint, MAX_AUTOMATIC_ATTEMPTS, nextAttemptAt, sendDecision, updateDraftHistory, writtenDraftStatus } from "./policy";
import { draftText, type CampaignIntelligence, type DraftRecord, type PersonalizedDraft } from "./types";
import { IntelligenceError } from "./errors";
import { uniquenessProblem } from "./uniqueness";
import { ImportedLeadError } from "@/lib/imported-leads/errors";
import { emailQualityIssues } from "@/lib/email/quality";
import { getPromptTemplate } from "@/lib/observability/langfuse";
import { effectiveVerification, mirrorImportedResearch, researchEvidence } from "@/lib/research/store";

type Person = typeof people.$inferSelect;
type Company = typeof companies.$inferSelect;
const reference = z.object({ tableRef: z.string().regex(/^[a-f0-9]{64}$/), rowId: z.number().int().positive() });
/**
 * What a lead's email may draw on. `digest` is the imported (Baserow) row's research digest; `researchDigest`
 * the research store's for a person researched here (ADR-006), so a change to either retires drafts written from it.
 */
export type Evidence = { facts: { id: string; text: string }[]; approvedResearch: boolean; sourceRowId?: number; verifiedRecipient: boolean; suppressed: boolean;
  digest: string | null; researchDigest?: string | null };

export async function leadEvidence(person: Person, company: Company | null): Promise<Evidence> {
  const facts = [
    { id: "contact-name", text: person.fullName ?? "" },
    { id: "contact-role", text: person.title ?? "" },
    { id: "contact-company", text: company?.name ?? "" },
    { id: "contact-company-domain", text: company?.domain ?? "" },
  ].filter((fact) => fact.text);
  const link = reference.safeParse(person.raw.campaignBaserow);
  if (!link.success) {
    // People and CRM leads: the research store. Unverified research only reaches the writer as grounded facts, and D3 holds those emails for review.
    const research = await researchEvidence(person.id, person.email);
    if (!research) return { facts, approvedResearch: false, verifiedRecipient: false, suppressed: false, digest: null };
    return { facts: [...facts, ...research.facts], approvedResearch: research.approved, verifiedRecipient: research.verifiedRecipient,
      suppressed: false, digest: null, researchDigest: research.digest };
  }
  const context = await initialOutreachContext(link.data.rowId, link.data.tableRef);
  if (context.lead.fields.Email?.trim().toLowerCase() !== person.email?.trim().toLowerCase()) {
    throw new IntelligenceError("The email in the source CRM changed. Review the contact before continuing.");
  }
  const [approvedInBaserow, eligibility, mirror] = await Promise.all([researchIsApproved(context.key, context.digest), leadEligibility(context.lead, context.connection),
    // Keep the research store's mirror of this Baserow row current; Baserow stays the source of truth.
    mirrorImportedResearch(context.connection.tableRef, context.lead, { personId: person.id }).catch(() => null)]);
  const approvedResearch = approvedInBaserow && Boolean(mirror && effectiveVerification(mirror) === "verified");
  if (approvedResearch) {
    for (const field of reportFields) {
      const text = context.lead.fields[field]?.trim();
      if (text) facts.push({ id: field, text: text.slice(0, 2500) });
    }
  }
  return { facts, approvedResearch, sourceRowId: context.lead.id, verifiedRecipient: !eligibility.reasons.some((reason) => reason.includes("must pass verification")),
    suppressed: eligibility.suppressed, digest: context.digest };
}

type DraftRow = typeof outreachEmailDrafts.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const LIVE = ["ready", "approved", "needs_review"] as const;
/** A generation claim older than this was left by a crashed worker and may be taken over. */
const CLAIM_EXPIRY_MS = 3 * 60_000;

export function toDraft(row: DraftRow): DraftRecord {
  return {
    id: row.id, cacheKey: row.cacheKey, step: row.step, subject: row.subject ?? "", body: row.body ?? "",
    generatedAt: (row.generatedAt ?? row.createdAt).toISOString(), evidence: row.evidence ?? [],
    approvedAt: row.status === "approved" && row.approvedAt ? row.approvedAt.toISOString() : null, approvedBy: row.approvedBy,
    status: row.status, strategyRevision: row.strategyRevision, agent: row.agent, model: row.model,
    agentPromptVersion: row.agentPromptVersion, taskPromptVersion: row.taskPromptVersion, profileVersion: row.profileVersion,
    executionId: row.executionId, editedBy: row.editedBy, agentOutput: row.agentOutput ?? null,
  };
}
/** The shape kept in outreach_leads.personalized_drafts, written alongside the table for rollback (ADR-005). */
function legacy(draft: DraftRecord): PersonalizedDraft {
  const { id, cacheKey, step, subject, body, generatedAt, evidence, approvedAt, approvedBy } = draft;
  return { id, cacheKey, step, subject, body, generatedAt, evidence, approvedAt, approvedBy };
}

export async function personalizationContext(campaignId: string, enrollmentId: string, step: number) {
  const [row] = await db.select({ campaign: outreachCampaigns, lead: outreachLeads, person: people, company: companies })
    .from(outreachLeads).innerJoin(outreachCampaigns, and(inOrg(outreachCampaigns), eq(outreachLeads.campaignId, outreachCampaigns.id)))
    .innerJoin(people, and(inOrg(people), eq(outreachLeads.personId, people.id)))
    .leftJoin(companies, and(inOrg(companies), eq(people.companyId, companies.id)))
    .where(and(eq(outreachCampaigns.id, campaignId), eq(outreachLeads.id, enrollmentId)));
  const strategy = row?.campaign.intelligence ? await leadStrategy(row.campaign.id, row.campaign.intelligence, row.lead) : null;
  if (!row || !strategy || !strategy.steps[step - 1]) throw new IntelligenceError("Personalized campaign step unavailable.", 404);
  const agent: "outreach" | "followUp" = step === 1 ? "outreach" : "followUp";
  const [evidence, prompt, profile, model, history, interactions, suppressed, doNotContact, rows] = await Promise.all([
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
    db.select().from(outreachEmailDrafts).where(and(inOrg(outreachEmailDrafts), eq(outreachEmailDrafts.leadId, row.lead.id), eq(outreachEmailDrafts.step, step)))
      .orderBy(desc(outreachEmailDrafts.createdAt)).limit(24),
  ]);
  const key = draftFingerprint({ campaignId, enrollmentId, step, revision: strategy.revision,
    email: row.person.email, evidence, history, interactions, prompt: prompt?.version, organization: profile?.version, model });
  const live = rows.find((item) => (LIVE as readonly string[]).includes(item.status)) ?? null;
  // A draft counts only for the strategy revision and evidence, prompt, profile and model it was written from:
  // any change to those retires it, approval included.
  const current = live && live.cacheKey === key && live.strategyRevision === strategy.revision ? toDraft(live) : null;
  const failed = rows.filter((item) => item.status === "failed" && item.cacheKey === key);
  return { ...row, strategy, agent, step, evidence, history, interactions, key, ready: Boolean(prompt && profile),
    eligible: Boolean(row.person.email && z.email().safeParse(row.person.email).success && !suppressed && !doNotContact && !evidence.suppressed
      && (!evidence.digest || evidence.verifiedRecipient) && evidence.facts.length),
    draft: current, stale: Boolean(live && !current),
    generating: rows.some((item) => item.status === "generating" && Date.now() - item.updatedAt.getTime() < CLAIM_EXPIRY_MS),
    failures: failed.length, retryAt: failed[0]?.nextAttemptAt ?? null, lastError: failed[0]?.lastError ?? null,
    versions: rows.filter((item) => !["generating", "failed"].includes(item.status)).slice(0, 6).map(toDraft) };
}
type Context = Awaited<ReturnType<typeof personalizationContext>>;

/**
 * The strategy a lead's draft is written from (plan §3.4): the campaign's current one, or — for a
 * lead mid-sequence on an older approved revision — that revision as approved. A revision missing
 * from the history (older than the 20 kept before revisions had a table) falls back to the current one.
 */
async function leadStrategy(campaignId: string, current: CampaignIntelligence,
  lead: { campaignRevision: number | null; currentStep: number }, executor: Pick<typeof db, "select"> = db): Promise<CampaignIntelligence> {
  const revision = effectiveRevision(lead, current.revision);
  if (revision === current.revision) return current;
  const [row] = await executor.select().from(outreachCampaignRevisions).where(and(inOrg(outreachCampaignRevisions),
    eq(outreachCampaignRevisions.campaignId, campaignId), eq(outreachCampaignRevisions.revision, revision))).limit(1);
  if (!row) return current;
  return { revision: row.revision, mode: row.mode, brief: row.brief, steps: row.steps,
    approvedAt: (row.approvedAt ?? row.createdAt).toISOString(), approvedBy: row.approvedBy, history: [] };
}

const aiDraft = draftText.extend({ evidence: z.array(z.string().max(100)).min(1).max(12) });
const partSchema = {
  subject: aiDraft.pick({ subject: true, evidence: true }),
  body: aiDraft.pick({ body: true, evidence: true }),
} as const;

/** Reserves the one generation a lead's step may have in flight, so two requests or workers never write it twice. */
async function claimGeneration(context: Context) {
  const id = randomUUID();
  const scope = and(inOrg(outreachEmailDrafts), eq(outreachEmailDrafts.leadId, context.lead.id), eq(outreachEmailDrafts.step, context.step));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const [claimed] = await db.insert(outreachEmailDrafts).values({
      organizationId: currentOrganizationId(), id, campaignId: context.campaign.id, leadId: context.lead.id, step: context.step,
      strategyRevision: context.strategy.revision, cacheKey: context.key, status: "generating", attempts: context.failures + 1, agent: context.agent,
    }).onConflictDoNothing().returning({ id: outreachEmailDrafts.id });
    if (claimed) return id;
    const expired = await db.update(outreachEmailDrafts).set({ status: "failed", lastError: "Generation did not finish.", updatedAt: new Date() })
      .where(and(scope, eq(outreachEmailDrafts.status, "generating"), lt(outreachEmailDrafts.updatedAt, new Date(Date.now() - CLAIM_EXPIRY_MS))))
      .returning({ id: outreachEmailDrafts.id });
    if (!expired.length) break;
  }
  throw new IntelligenceError("This email is already being written. It will appear when it is ready.", 409);
}

async function releaseClaim(context: Context, claimId: string, error: unknown, cancelled: boolean) {
  const attempts = context.failures + 1;
  const message = error instanceof IntelligenceError || error instanceof ImportedLeadError ? error.message : "The model could not write a valid email.";
  await db.update(outreachEmailDrafts).set(cancelled ? { status: "superseded", lastError: "Cancelled.", updatedAt: new Date() } : {
    status: "failed", lastError: message.slice(0, 500), nextAttemptAt: nextAttemptAt(attempts), updatedAt: new Date(),
  }).where(and(inOrg(outreachEmailDrafts), eq(outreachEmailDrafts.id, claimId), eq(outreachEmailDrafts.status, "generating")));
}

export async function generatePersonalized(context: Context, part: "all" | "subject" | "body", organization: string, signal: AbortSignal, force = false) {
  if (context.draft && !force && part === "all") return context.draft;
  if (!context.eligible || !context.ready) throw new IntelligenceError("Check recipient eligibility, the published agent prompt and the approved organization profile.");
  if (part !== "all" && !context.draft) throw new IntelligenceError("Generate a complete current draft before regenerating one part.");
  const claimId = await claimGeneration(context);
  try {
    const [run, task, writing, peers] = await Promise.all([prepareLeadAgent(context.agent, organization, context.person.id, signal), getPromptTemplate("outreach/personalized-email"),
      getPromptTemplate("email/writing-system"), uniquenessPeers(context)]);
    const schema = part === "all" ? aiDraft : partSchema[part];
    const facts = new Set(context.evidence.facts.map((fact) => fact.id));
    let info: Parameters<Parameters<typeof run>[0]>[1] | null = null;
    const result = await withApiUsage({ campaignId: context.campaign.id }, () => run((infer, meta) => {
      info = meta;
      return infer({
        schema: schema as z.ZodType<{ subject?: string; body?: string; evidence: string[] }>,
        tool: "submit_personalized_campaign_email",
        // The email writing system (docs/email/writing-system.md) applies to every campaign email.
        instructions: `${task.text}\n\n${writing.text}`,
        input: { part, facts: context.evidence.facts, strategy: context.strategy.brief, step: context.strategy.steps[context.step - 1],
          priorInteractions: context.interactions, pastEmails: context.history.map((item) => ({ ...item, body: (item.body ?? "").slice(0, 900) })), existing: context.draft && {
            subject: context.draft.subject, body: context.draft.body,
          } },
        validate: (output) => {
          if (output.evidence.some((id) => !facts.has(id))) throw new Error("Unknown evidence ID.");
          const candidate = checkedText({ subject: output.subject ?? context.draft?.subject, body: output.body !== undefined ? plainEmailBody(output.body) : context.draft?.body });
          if (context.history.some((item) => (item.body ?? "").trim().replace(/\s+/g, " ") === candidate.body.trim().replace(/\s+/g, " "))) {
            throw new Error("The new draft repeats a previously sent body.");
          }
          if (part !== "subject") {
            const issues = emailQualityIssues({ subject: part === "body" ? null : candidate.subject, body: candidate.body,
              previousBodies: context.history.map((item) => item.body ?? "") });
            if (issues.length) throw new Error(`Follow the email writing system: ${issues.join(" ")}`);
          }
          // Every lead's email is its own (ADR-006 §8): only the parts being written are checked.
          const problem = uniquenessProblem(candidate, {
            sameStepSubjects: part === "body" ? [] : peers.sameStepSubjects, ownSubjects: part === "body" ? [] : peers.ownSubjects,
            sameStepBodies: part === "subject" ? [] : peers.sameStepBodies });
          if (problem) throw new Error(problem);
        },
      });
    }));
    const content = checkedText({ subject: result.subject ?? context.draft?.subject, body: result.body !== undefined ? plainEmailBody(result.body) : context.draft?.body });
    const meta = info as Parameters<Parameters<typeof run>[0]>[1] | null;
    return await storeDraft(context, content, [...new Set(result.evidence)], force || part !== "all", {
      claimId, provenance: { model: meta?.model ?? null, agentPromptVersion: meta?.agentPromptVersion ?? null, profileVersion: meta?.profileVersion ?? null,
        executionId: meta?.executionId ?? null, taskPromptVersion: task.version },
    });
  } catch (error) {
    await releaseClaim(context, claimId, error, signal.aborted);
    throw error;
  }
}

/** Other leads' emails for this step and this lead's other steps, for the uniqueness check. */
async function uniquenessPeers(context: Context) {
  const rows = await db.select({ leadId: outreachEmailDrafts.leadId, step: outreachEmailDrafts.step, subject: outreachEmailDrafts.subject, body: outreachEmailDrafts.body })
    .from(outreachEmailDrafts).where(and(inOrg(outreachEmailDrafts), eq(outreachEmailDrafts.campaignId, context.campaign.id),
      inArray(outreachEmailDrafts.status, [...LIVE, "sent"]),
      sql`(${outreachEmailDrafts.step} = ${context.step} or ${outreachEmailDrafts.leadId} = ${context.lead.id})`))
    .orderBy(desc(outreachEmailDrafts.updatedAt)).limit(400);
  const sameStep = rows.filter((row) => row.step === context.step && row.leadId !== context.lead.id);
  return {
    sameStepSubjects: sameStep.map((row) => row.subject ?? ""),
    sameStepBodies: sameStep.slice(0, 200).map((row) => row.body ?? ""),
    ownSubjects: [...rows.filter((row) => row.leadId === context.lead.id && row.step !== context.step).map((row) => row.subject ?? ""),
      ...context.history.filter((item) => item.step !== context.step).map((item) => item.subject ?? "")].filter(Boolean),
  };
}

type Provenance = Pick<DraftRow, "model" | "agentPromptVersion" | "profileVersion" | "executionId" | "taskPromptVersion">;

/** A person's edit of the current draft: a new version, approval cleared. */
export async function savePersonalized(context: Context, content: unknown, evidence: string[], replace: boolean, editedBy: string | null = null) {
  const provenance: Provenance = { model: context.draft?.model ?? null, agentPromptVersion: context.draft?.agentPromptVersion ?? null,
    profileVersion: context.draft?.profileVersion ?? null, executionId: context.draft?.executionId ?? null, taskPromptVersion: context.draft?.taskPromptVersion ?? null };
  return storeDraft(context, checkedText(content), evidence, replace, { provenance, editedBy });
}

async function storeDraft(context: Context, content: { subject: string; body: string }, evidence: string[], replace: boolean,
  options: { claimId?: string; provenance: Provenance; editedBy?: string | null }) {
  const fresh = await personalizationContext(context.campaign.id, context.lead.id, context.step);
  if (fresh.key !== context.key || !fresh.eligible) throw new IntelligenceError("The contact or strategy changed. Refresh the preview.");
  return changeDraft(fresh, async (tx, live) => {
    if (live && live.cacheKey === context.key && !replace) {
      if (options.claimId) await tx.update(outreachEmailDrafts).set({ status: "superseded", updatedAt: new Date() }).where(eq(outreachEmailDrafts.id, options.claimId));
      return { row: live };
    }
    if (replace && live?.id !== context.draft?.id) throw new IntelligenceError("A newer draft is available. Reload before editing.");
    const now = new Date();
    if (live) await tx.update(outreachEmailDrafts).set({ status: "superseded", updatedAt: now }).where(eq(outreachEmailDrafts.id, live.id));
    const values = { ...content, evidence, ...options.provenance, editedBy: options.editedBy ?? null,
      status: writtenDraftStatus(fresh.strategy.mode, fresh.evidence.approvedResearch, evidence.length),
      cacheKey: context.key, strategyRevision: context.strategy.revision, generatedAt: now, lastError: null, nextAttemptAt: null, updatedAt: now };
    const [row] = options.claimId
      ? await tx.update(outreachEmailDrafts).set(values)
        .where(and(eq(outreachEmailDrafts.id, options.claimId), eq(outreachEmailDrafts.status, "generating"))).returning()
      : await tx.insert(outreachEmailDrafts).values({ ...values, organizationId: currentOrganizationId(), id: randomUUID(),
        campaignId: context.campaign.id, leadId: context.lead.id, step: context.step, agent: context.agent }).returning();
    if (!row) throw new IntelligenceError("This generation was replaced. Reload the preview.", 409);
    return { row, legacy: (versions: PersonalizedDraft[] | null) => updateDraftHistory(versions, legacy(toDraft(row))) };
  });
}

/**
 * Changes a lead's live draft under the campaign and lead locks: the strategy
 * revision must be unchanged and the step unsent. The legacy jsonb copy is
 * updated in the same transaction.
 */
async function changeDraft(context: Context, update: (tx: Tx, live: DraftRow | null) => Promise<{
  row: DraftRow; legacy?: (versions: PersonalizedDraft[] | null) => PersonalizedDraft[];
}>): Promise<DraftRecord> {
  return db.transaction(async (tx) => {
    const [lockedCampaign] = await tx.select({ strategy: outreachCampaigns.intelligence })
      .from(outreachCampaigns).where(and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, context.campaign.id))).for("update");
    const scope = and(eq(outreachLeads.id, context.lead.id), eq(outreachLeads.campaignId, context.campaign.id));
    const [lead] = await tx.select({ drafts: outreachLeads.personalizedDrafts, step: outreachLeads.currentStep, campaignRevision: outreachLeads.campaignRevision })
      .from(outreachLeads).where(scope).for("update");
    // The lead's own revision (plan §3.4) must be the one the draft was written from.
    if (!lockedCampaign?.strategy || !lead
      || effectiveRevision({ campaignRevision: lead.campaignRevision, currentStep: lead.step }, lockedCampaign.strategy.revision) !== context.strategy.revision) {
      throw new IntelligenceError("The strategy changed.");
    }
    if (context.step <= lead.step) throw new IntelligenceError("That step has already been sent.");
    const [live] = await tx.select().from(outreachEmailDrafts).where(and(inOrg(outreachEmailDrafts), eq(outreachEmailDrafts.leadId, context.lead.id),
      eq(outreachEmailDrafts.step, context.step), inArray(outreachEmailDrafts.status, [...LIVE]))).for("update");
    const result = await update(tx, live ?? null);
    if (result.legacy) await tx.update(outreachLeads).set({ personalizedDrafts: result.legacy(lead.drafts) }).where(scope);
    return toDraft(result.row);
  });
}

export async function approvePersonalized(context: Context, id: string, actor: string) {
  if (!context.strategy.approvedAt || !context.eligible) throw new IntelligenceError("Approve the strategy and check the recipient first.");
  return changeDraft(context, async (tx, live) => {
    if (!live || live.id !== id || live.cacheKey !== context.key) throw new IntelligenceError("Review the latest current email.");
    if (live.status === "approved") return { row: live };
    const now = new Date();
    const [row] = await tx.update(outreachEmailDrafts).set({ status: "approved", approvedAt: now, approvedBy: actor, updatedAt: now })
      .where(eq(outreachEmailDrafts.id, id)).returning();
    return { row, legacy: (versions) => (versions ?? []).map((item) => item.id === id ? { ...item, approvedAt: now.toISOString(), approvedBy: actor } : item) };
  });
}

/**
 * The email the scheduler may send for this step, or why the lead is held.
 * Automatic mode writes a missing draft here, retrying with backoff; after
 * MAX_AUTOMATIC_ATTEMPTS failures a person must review it. Never a template.
 */
export async function draftForCampaignSend(context: Context): Promise<{ draft: DraftRecord | null; hold: OutreachHoldReason | null }> {
  if (context.draft?.status === "needs_review") return { draft: null, hold: "needs_review" };
  const decision = sendDecision({ strategy: context.strategy, eligible: context.eligible, ready: context.ready, draft: context.draft,
    failures: context.failures, retryAt: context.retryAt });
  if (decision === null) return { draft: context.draft, hold: null };
  if (decision !== "generate") return { draft: null, hold: decision };
  if (context.generating) return { draft: null, hold: null };
  try {
    const draft = await generatePersonalized(context, "all", currentOrganizationId(), AbortSignal.timeout(55000));
    // Unverified or uncited research: written, but a person reviews it before it can send (D3).
    if (draft.status === "needs_review") return { draft: null, hold: "needs_review" };
    return canSendPersonalized(context.strategy, draft) ? { draft, hold: null } : { draft: null, hold: "awaiting_approval" };
  } catch (error) {
    if (error instanceof IntelligenceError && error.status === 409) return { draft: null, hold: null };
    return { draft: null, hold: context.failures + 1 >= MAX_AUTOMATIC_ATTEMPTS ? "needs_review" : "generation_failed" };
  }
}

/** Used in the final provider gate to reject a draft that was replaced or unapproved after the send claim. */
export function draftStillCurrent(id: string, step: number, revision: number, manual: boolean) {
  return sql<boolean>`exists (
    select 1 from outreach_email_drafts d join outreach_campaigns c on c.id = d.campaign_id and c.organization_id = d.organization_id
      join outreach_leads l on l.id = d.lead_id
    where d.id = ${id} and d.lead_id = ${outreachLeads.id} and d.step = ${step} and d.organization_id = ${currentOrganizationId()}
      and c.status = 'active' and ${effectiveRevisionSql("l", "c")} = ${revision}
      and (c.intelligence->>'revision' <> ${String(revision)} or c.intelligence->>'approvedAt' is not null)
      and d.strategy_revision = ${revision}
      and d.status in ('ready', 'approved') and (not ${manual} or d.status = 'approved')
  )`;
}

/** After the provider accepted it: the draft is spent and cannot be sent again. */
export async function markDraftSent(id: string, emailId: string) {
  await db.update(outreachEmailDrafts).set({ status: "sent", sentEmailId: emailId, updatedAt: new Date() })
    .where(and(inOrg(outreachEmailDrafts), eq(outreachEmailDrafts.id, id)));
}

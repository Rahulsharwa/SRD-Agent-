import { v2DraftStatus } from "../v2/status";
import { crmConversations, crmConversationMessages } from "@/lib/crm/schema";
import { isBudgetPause } from "@/lib/api-usage/budgets";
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
import { modelRoleFor } from "@/lib/agent-prompts/config";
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
import { ensurePersonResearch } from "@/lib/research/run";
import { v2Context } from "../v2/version";
import type { CampaignContext } from "../v2/context";
import { stageTiming } from "../v2/timing";
import { buildV2Record, type RecordProfile, type SentEmail } from "../v2/record";
import { campaignSenderVerified, hasUnsettledSend, researchDraftFor, runV2Agent, runV2Research, runV2Sequence, sentHistory, usableResearch } from "../v2/engine.server";
import { SEQUENCE_ANGLES, sequenceForStep, splitSequence, type V2SequenceEmail } from "../v2/sequence";
import { storableV2Output } from "../v2/persist";
import { checkEditedV2Text, sentBodiesBefore } from "../v2/validate";
import type { V2Output, V2Record } from "../v2/types";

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

/**
 * Why an email is written. `live` is the email that may be sent (the scheduler,
 * the approval list); `preview` is a sample shown on the Preview page for a lead
 * a person chose. A preview is keyed apart, stored as `preview_only`, never
 * changes the lead or its live drafts, and can never be approved or sent.
 */
export type DraftPurpose = "live" | "preview";

export async function personalizationContext(campaignId: string, enrollmentId: string, step: number, purpose: DraftPurpose = "live") {
  const [row] = await db.select({ campaign: outreachCampaigns, lead: outreachLeads, person: people, company: companies })
    .from(outreachLeads).innerJoin(outreachCampaigns, and(inOrg(outreachCampaigns), eq(outreachLeads.campaignId, outreachCampaigns.id)))
    .innerJoin(people, and(inOrg(people), eq(outreachLeads.personId, people.id)))
    .leftJoin(companies, and(inOrg(companies), eq(people.companyId, companies.id)))
    .where(and(eq(outreachCampaigns.id, campaignId), eq(outreachLeads.id, enrollmentId)));
  const strategy = row?.campaign.intelligence ? await leadStrategy(row.campaign.id, row.campaign.intelligence, row.lead) : null;
  if (!row || !strategy || !strategy.steps[step - 1]) throw new IntelligenceError("Personalized campaign step unavailable.", 404);
  const v2 = v2Context(row.campaign);
  const agent = v2 ? (step === 1 ? "v2FirstTouch" as const : "v2FollowUp" as const) : step === 1 ? "outreach" as const : "followUp" as const;
  // Who writes it. A live email is written on its own when it is due: the first by the First-touch writer
  // (Agent 02), each follow-up by the Follow-up writer (Agent 03) from what was actually sent. A preview is
  // Agent 05's, the Sequence writer: five samples in one run, split into the per-step shapes (`agent`) they
  // are validated as. Legacy campaigns keep Outreach and Follow-up.
  const writer = !v2 ? agent : purpose === "live" ? agent : "v2Sequence" as const;
  const [evidence, prompt, profile, model, history, interactions, suppressed, doNotContact, rows] = await Promise.all([
    leadEvidence(row.person, row.company), currentPublishedPrompt(writer), approvedOrganizationProfile(), agentModelSettings(modelRoleFor(writer)),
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
  const emailValid = Boolean(row.person.email && z.email().safeParse(row.person.email).success);
  if (purpose === "preview" && !v2) throw new IntelligenceError("Previews are written for V2 campaigns only.");
  const v2State = v2 ? await loadV2State({ campaign: row.campaign, context: v2, lead: row.lead, email: row.person.email, evidence, strategy, step, emailValid,
    profileVersion: profile?.version ?? null, purpose }) : null;
  // A live follow-up is written from what was sent, so it is keyed by it; Agent 05's samples are written before
  // anything is sent, and a first touch has nothing sent before it.
  const written = !v2 ? { history, interactions } : writer === "v2FollowUp"
    ? { writer, sent: v2State!.sent.map((email) => [email.stepNumber, email.messageId ?? email.subject]) } : { writer };
  const key = draftFingerprint({ campaignId, enrollmentId, step, revision: strategy.revision,
    email: row.person.email, evidence, ...written, prompt: prompt?.version, organization: profile?.version, model,
    // A V2 draft is also tied to the context, the run mode and the research it was written from.
    // A preview and the live email are never the same draft: the purpose is part of the key.
    ...(v2State ? { v2: { context: v2, mode: v2State.mode, research: v2State.research?.id ?? null, purpose } } : {}) });
  // A preview context sees no live draft (it neither shows, replaces nor approves one).
  const live = purpose === "preview" ? null : rows.find((item) => (LIVE as readonly string[]).includes(item.status)) ?? null;
  // A draft counts only for the strategy revision and evidence, prompt, profile and model it was written from:
  // any change to those retires it, approval included.
  const current = live && live.cacheKey === key && live.strategyRevision === strategy.revision ? toDraft(live) : null;
  const failed = rows.filter((item) => item.status === "failed" && item.cacheKey === key);
  const preview = rows.find((item) => item.status === "preview_only" && item.cacheKey === key);
  // A sample of this strategy revision written from older inputs (prompt, model, research): still shown, marked
  // outdated, so the lead list (which counts by revision) and the emails agree; it never counts as current.
  const outdated = preview ? undefined : rows.find((item) => item.status === "preview_only" && item.strategyRevision === strategy.revision);
  return { ...row, purpose, strategy, agent, writer, step, evidence, history, interactions, key, profile, ready: Boolean(prompt && profile && (!v2State || v2State.researchPrompt)),
    // A V2 enrollment is eligible to be written for when it may be contacted at all; a missing send
    // prerequisite (verified address, sender, approval) makes it a preview, not ineligible.
    // (The package's input contract needs the company: identity.company_name is required and non-empty.)
    eligible: v2State ? Boolean(emailValid && row.company?.name?.trim() && !suppressed && !doNotContact && !evidence.suppressed)
      : Boolean(emailValid && !suppressed && !doNotContact && !evidence.suppressed
      && (!evidence.digest || evidence.verifiedRecipient) && evidence.facts.length),
    v2: v2State && { ...v2State,
      previewDraft: preview ? toDraft(preview) : null,
      previewOutdated: outdated ? toDraft(outdated) : null,
      declined: rows.find((item) => item.status === "failed" && item.cacheKey === key && item.agentOutput) ?? null },
    draft: current, stale: Boolean(live && !current),
    generating: rows.some((item) => item.status === "generating" && Date.now() - item.updatedAt.getTime() < CLAIM_EXPIRY_MS),
    failures: failed.length, retryAt: failed[0]?.nextAttemptAt ?? null, lastError: failed[0]?.lastError ?? null,
    versions: rows.filter((item) => !["generating", "failed"].includes(item.status)).slice(0, 6).map(toDraft) };
}
type Context = Awaited<ReturnType<typeof personalizationContext>>;

/**
 * A V2 enrollment's run state: live or preview (package README: a preview
 * whenever a send prerequisite is missing), its research row and key, and
 * when the stage is due. Everything a record needs that the legacy context lacks.
 */
async function loadV2State(input: {
  campaign: typeof outreachCampaigns.$inferSelect; context: CampaignContext; lead: typeof outreachLeads.$inferSelect; email: string | null;
  evidence: Evidence; strategy: CampaignIntelligence; step: number; emailValid: boolean; profileVersion: number | null; purpose: DraftPurpose;
}) {
  const [senderVerified, researchPrompt, research, sent, pendingSend] = await Promise.all([
    campaignSenderVerified(input.campaign), currentPublishedPrompt("v2Research"), researchDraftFor(input.lead.id), sentHistory(input.lead.id), hasUnsettledSend(input.lead.id)]);
  const emailVerified = input.emailValid && input.evidence.verifiedRecipient;
  // A preview is always a preview, whatever the campaign could send.
  const live = input.purpose === "live" && Boolean(input.strategy.approvedAt && senderVerified && emailVerified);
  const researchKey = draftFingerprint({ v2Research: true, campaignId: input.campaign.id, enrollmentId: input.lead.id, revision: input.strategy.revision,
    context: input.context, email: input.email, evidence: input.evidence, prompt: researchPrompt?.version ?? null, organization: input.profileVersion });
  const stage = input.step - 1;
  const lastSent = sent.at(-1)?.sentAt ?? null;
  const timing = stageTiming({ context: input.context, stage, now: new Date(), firstSentAt: sent[0]?.sentAt ?? null, lastSentAt: lastSent });
  return { context: input.context, mode: live ? "live" as const : "preview" as const, senderVerified, emailVerified, researchPrompt, research,
    researchKey, research_ready: usableResearch(research, researchKey) !== null, sent, pendingSend, stage, timing };
}

/** The record for this enrollment and stage (null stage: research), from trusted rows only. */
function v2RecordFor(context: Context, stage: number | null, research: unknown, organizationName: string) {
  const v2 = context.v2!;
  const profile = context.profile?.profile as RecordProfile | undefined;
  return buildV2Record({
    organizationId: currentOrganizationId(), organizationName,
    campaign: { id: context.campaign.id, name: context.campaign.name, status: context.campaign.status, context: v2.context, brief: context.strategy.brief,
      approved: Boolean(context.strategy.approvedAt), mode: context.strategy.mode, revision: context.strategy.revision },
    lead: { id: context.lead.id, personId: context.person.id },
    person: { firstName: context.person.firstName, lastName: context.person.lastName, fullName: context.person.fullName, title: context.person.title, email: context.person.email },
    company: context.company ? { name: context.company.name, domain: context.company.domain } : null,
    profile: profile ?? null, facts: context.evidence.facts, factsVerified: context.evidence.approvedResearch,
    emailVerified: v2.emailVerified, senderVerified: v2.senderVerified, mode: v2.mode, now: new Date(), stage,
    dueAt: "dueAt" in v2.timing ? v2.timing.dueAt : null, minGapSatisfied: v2.timing.status === "due", pendingSend: v2.pendingSend,
    history: v2.sent satisfies SentEmail[], research,
  });
}

/** Agent 04's base record for an enrollment: no stage (a reply), with the enrollment's research when it is ready. */
export function v2ReplyBaseRecord(context: Context, organizationName: string) {
  const research = context.v2?.research?.agentOutput as { action?: string; research?: unknown } | null | undefined;
  return v2RecordFor(context, null, research?.action === "research_ready" ? research.research ?? null : null, organizationName);
}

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
      strategyRevision: context.strategy.revision, cacheKey: context.key, status: "generating", attempts: context.failures + 1, agent: context.writer,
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
  // A cancellation or a budget pause is not a failed attempt: it leaves no failure behind to count toward review.
  const notFailed = cancelled ? "Cancelled." : isBudgetPause(error) ? "Paused by an API usage budget." : null;
  await db.update(outreachEmailDrafts).set(notFailed ? { status: "superseded", lastError: notFailed, updatedAt: new Date() } : {
    status: "failed", lastError: message.slice(0, 500), nextAttemptAt: nextAttemptAt(attempts), updatedAt: new Date(),
  }).where(and(inOrg(outreachEmailDrafts), eq(outreachEmailDrafts.id, claimId), eq(outreachEmailDrafts.status, "generating")));
}

export async function generatePersonalized(context: Context, part: "all" | "subject" | "body", organization: string, signal: AbortSignal, force = false,
  instruction: string | null = null) {
  if (context.v2) return generateV2(context, part, organization, signal, force, instruction);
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


/** Thrown when Agent 01 held the research, or a writer declined: a person decides, nothing is retried. */
export class V2HeldError extends IntelligenceError {
  constructor(message: string) { super(message, 422); }
}

/**
 * The enrollment's research, run now when missing or stale. Research held by
 * Agent 01 (research needed, hold, stop, human review) is a person's to look at.
 */
export async function ensureV2Research(context: Context, organization: string, signal: AbortSignal) {
  const v2 = context.v2!;
  const current = usableResearch(v2.research, v2.researchKey);
  if (current) return current;
  if (v2.research && v2.research.cacheKey === v2.researchKey && v2.research.status === "needs_review") {
    throw new V2HeldError(`Research is held for review (${v2.research.lastError ?? "agent decision"}).`);
  }
  const row = await runV2Research({ campaignId: context.campaign.id, leadId: context.lead.id, personId: context.person.id, key: v2.researchKey,
    strategyRevision: context.strategy.revision, record: v2RecordFor(context, 0, null, organization), organization, signal });
  const research = usableResearch(row, v2.researchKey);
  if (!research) throw new V2HeldError(`Research is held for review (${row.lastError ?? "agent decision"}).`);
  return research;
}

/** A V2 email: written by the Sequence writer from the record and Agent 01's plan, validated, stored with its audit. */
async function generateV2(context: Context, part: "all" | "subject" | "body", organization: string, signal: AbortSignal, force: boolean, instruction: string | null = null) {
  const v2 = context.v2!;
  if (part !== "all") throw new IntelligenceError("A V2 email is written whole, so its technique audit matches the text. Regenerate the email.");
  if (!force && context.draft) return context.draft;
  if (!force && v2.previewDraft) return v2.previewDraft;
  // A live email is written only once the lead can be sent to; until then the Preview shows samples.
  if (context.purpose === "live" && v2.mode === "preview") {
    throw new IntelligenceError("This lead can't be sent to yet (approved strategy, verified sender or verified address missing). Preview it instead.");
  }
  // A live follow-up builds on what was actually sent: it is written only once the email before it went out.
  if (context.purpose === "live" && context.step > 1 && !v2.sent.some((email) => email.stepNumber === context.step - 1)) {
    throw new IntelligenceError(`Email ${context.step} is written after email ${context.step - 1} is sent. Preview it instead.`, 409);
  }
  if (!context.eligible || !context.ready) throw new IntelligenceError("Check the recipient, the published V2 agent prompts and the approved organization profile.");
  if (!force && v2.declined) throw new V2HeldError(`The agent held this email (${v2.declined.lastError ?? "agent decision"}).`);
  // Research once: the campaign's email plan (Agent 01) builds on the person's research report. A person
  // with none (not discovered, imported or researched for another campaign) is researched first, and the
  // report is kept on the person for every other campaign and page.
  if (!context.evidence.digest && !context.evidence.researchDigest) {
    await ensurePersonResearch(context.person.id, organization, signal);
    const fresh = await personalizationContext(context.campaign.id, context.lead.id, context.step, context.purpose);
    if (!fresh.evidence.researchDigest) throw new V2HeldError("There is nothing to write from: research found nothing and the person has no name with a company or role. Add their details, then try again.");
    return generateV2(fresh, part, organization, signal, force, instruction);
  }
  const research = await ensureV2Research(context, organization, signal);
  // The draft is keyed by the research it is written from: research made just now means a new key.
  if (!v2.research_ready) {
    const fresh = await personalizationContext(context.campaign.id, context.lead.id, context.step, context.purpose);
    if (!fresh.v2?.research_ready) throw new IntelligenceError("The research changed while it was written. Try again.", 409);
    return generateV2(fresh, part, organization, signal, force, instruction);
  }
  if (context.writer === "v2FirstTouch" || context.writer === "v2FollowUp") return generateV2Email(context, context.writer, research, organization, signal, instruction);
  return generateV2Sequence(context, research, organization, signal, force, instruction);
}

/**
 * What a live email was written from (G7), kept in its agent_output beside the
 * prompt, profile and model provenance columns: the strategy revision, the
 * campaign email plan (step-0 row) and the person's research report.
 */
function draftVersions(context: Context, research: unknown) {
  const plan = context.v2?.research;
  return { strategyRevision: context.strategy.revision, plan: plan ? { id: plan.id, writtenAt: (plan.generatedAt ?? plan.updatedAt)?.toISOString() ?? null,
    promptVersion: plan.agentPromptVersion ?? null } : null, planUsed: research !== null && research !== undefined,
    leadResearch: { id: context.evidence.sourceRowId ?? null, digest: context.evidence.researchDigest ?? context.evidence.digest ?? null } };
}

/**
 * A live email, written on its own when it is due: the first by the
 * First-touch writer (Agent 02), a follow-up by the Follow-up writer (Agent
 * 03) from the emails actually sent (record.history). Never copied from a
 * preview. A decision not to write (a hold, a stop, a review) is kept on the
 * claimed step as the agent's, and the lead waits for a person.
 */
async function generateV2Email(context: Context, agent: "v2FirstTouch" | "v2FollowUp", research: unknown, organization: string, signal: AbortSignal,
  instruction: string | null) {
  const v2 = context.v2!;
  const claimId = await claimGeneration(context);
  try {
    const record = v2RecordFor(context, context.step - 1, research, organization);
    const { output, warnings, info } = await runV2Agent(agent, record, organization, context.person.id, signal, { instruction });
    const provenance = { model: info.model, agentPromptVersion: info.agentPromptVersion, profileVersion: info.profileVersion,
      executionId: info.executionId, taskPromptVersion: info.taskPromptVersion };
    if (output.action !== (agent === "v2FirstTouch" ? "draft_initial" : "draft_followup") || !output.history_draft) {
      await db.update(outreachEmailDrafts).set({ status: "failed", agentOutput: { ...output, warnings } as never, lastError: `${output.action}: ${output.reason_code}`.slice(0, 500),
        nextAttemptAt: null, ...provenance, updatedAt: new Date() })
        .where(and(inOrg(outreachEmailDrafts), eq(outreachEmailDrafts.id, claimId), eq(outreachEmailDrafts.status, "generating")));
      throw new V2HeldError(`The ${agent === "v2FirstTouch" ? "first-touch" : "follow-up"} writer held this lead (${output.action}: ${output.reason_code}).`);
    }
    const content = { subject: output.history_draft.Subject, body: output.history_draft.Body_Text };
    return await storeDraft(context, content, [...new Set(output.sales_intelligence?.evidence_ids ?? [])], Boolean(context.draft), {
      claimId, provenance, agentOutput: { ...storableV2Output(output), warnings, writer: agent, versions: draftVersions(context, research) },
      // Whether the email waits for a person is the campaign's approval mode, never the model's say.
      status: v2DraftStatus(agent, { ...output, next_action: { ...output.next_action,
        action: context.strategy.mode === "automatic" ? "queue_for_validation" : "await_approval" } }, v2.mode, context.strategy.mode) });
  } catch (error) {
    if (!(error instanceof V2HeldError)) await releaseClaim(context, claimId, error, signal.aborted);
    throw error;
  }
}

/**
 * Agent 05, the Sequence writer: a lead's five preview samples in one run,
 * stored as `preview_only` steps 1–5; a rewrite writes one sample with the
 * other four as context and keeps them as they are. A genuine blocker (never
 * sparse research) is the agent's hold: nothing is written.
 */
async function generateV2Sequence(context: Context, research: unknown, organization: string, signal: AbortSignal, force: boolean, instruction: string | null) {
  // Agent 05 writes samples only: a live email is always written on its own, when it is due.
  if (context.purpose !== "preview") throw new Error("The Sequence writer writes previews only.");
  const whole = !force;
  const steps = await Promise.all([1, 2, 3, 4, 5].map((step) => step === context.step ? context : personalizationContext(context.campaign.id, context.lead.id, step, context.purpose)));
  if (whole && !force && steps[0]!.v2?.declined) throw new V2HeldError(`The sequence writer held this lead (${steps[0]!.v2.declined.lastError ?? "agent decision"}).`);
  const target = whole ? steps[0]! : context;
  const claimId = await claimGeneration(target);
  try {
    const record = v2RecordFor(steps[0]!, 0, research, organization);
    const rewrite = whole ? undefined : { sequence: sequenceForStep(context.step), instruction, current: steps.map((step, index) => currentSequenceEmail(step, index)) };
    const { output, warnings, info } = await runV2Sequence(record, organization, context.person.id, signal, rewrite);
    const provenance = { model: info.model, agentPromptVersion: info.agentPromptVersion, profileVersion: info.profileVersion,
      executionId: info.executionId, taskPromptVersion: info.taskPromptVersion };
    if (output.action !== "draft_sequence") {
      // A genuine blocker, a hold or a stop: kept as the agent's decision on the claimed step, not retried.
      await db.update(outreachEmailDrafts).set({ status: "failed", agentOutput: { ...output, warnings } as never, lastError: `${output.action}: ${output.reason_code}`.slice(0, 500),
        nextAttemptAt: null, ...provenance, updatedAt: new Date() })
        .where(and(inOrg(outreachEmailDrafts), eq(outreachEmailDrafts.id, claimId), eq(outreachEmailDrafts.status, "generating")));
      throw new V2HeldError(`The sequence writer held this lead (${output.action}: ${output.reason_code}).`);
    }
    let result: DraftRecord | null = null;
    for (const email of splitSequence(output, record)) {
      const step = steps[email.step - 1]!;
      if (!whole && email.step !== context.step) continue;
      const stored = { ...storableV2Output(email.output), warnings: warnings.filter((warning) => warning.startsWith(`Email ${email.step}:`)),
        sequence: { writer: "v2Sequence", angle: email.angle } };
      const content = { subject: email.output.history_draft!.Subject, body: email.output.history_draft!.Body_Text };
      const evidence = [...new Set(email.output.sales_intelligence?.evidence_ids ?? [])];
      const claim = email.step === target.step ? claimId : undefined;
      const draft = await storePreview(step, content, evidence, { claimId: claim, provenance, agentOutput: stored });
      if (email.step === context.step) result = draft;
    }
    if (!result) throw new IntelligenceError("The sequence was written without this email. Try again.");
    return result;
  } catch (error) {
    if (!(error instanceof V2HeldError)) await releaseClaim(target, claimId, error, signal.aborted);
    throw error;
  }
}

/** What Agent 05 is shown of one step when it rewrites another: the sent email, the current draft, or nothing. */
function currentSequenceEmail(step: Context, index: number): V2SequenceEmail | null {
  const angle = SEQUENCE_ANGLES[index]!;
  const sent = step.v2?.sent.find((email) => email.stepNumber === step.step);
  const draft = step.draft ?? step.v2?.previewDraft;
  const output = draft?.agentOutput as (V2Output & { sequence?: { angle?: string } }) | null | undefined;
  const subject = sent?.subject ?? draft?.subject;
  const body = sent?.body ?? draft?.body;
  if (!subject || !body) return null;
  return { Sequence: index, angle: (output?.sequence?.angle as typeof angle | undefined) ?? angle, Subject: subject, Body_Text: body,
    sales_intelligence: output?.sales_intelligence ?? { techniques_used: [], evidence_ids: [] } };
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
  if (context.v2) return saveV2Edit(context, content, evidence, replace, editedBy);
  const provenance: Provenance = { model: context.draft?.model ?? null, agentPromptVersion: context.draft?.agentPromptVersion ?? null,
    profileVersion: context.draft?.profileVersion ?? null, executionId: context.draft?.executionId ?? null, taskPromptVersion: context.draft?.taskPromptVersion ?? null };
  return storeDraft(context, checkedText(content), evidence, replace, { provenance, editedBy });
}

/**
 * A person's edit of a V2 draft. The text is canonical, so the structure
 * rules are re-checked (the edit is refused otherwise) and techniques whose
 * excerpt the edit removed are marked stale in the stored audit.
 */
async function saveV2Edit(context: Context, content: unknown, evidence: string[], replace: boolean, editedBy: string | null) {
  const current = context.draft;
  if (!current?.agentOutput) throw new IntelligenceError(context.v2?.previewDraft ? "A preview cannot be edited into a live email. Generate it again once the campaign can send." : "Generate the email before editing it.");
  const text = draftText.parse(content);
  const record = v2RecordFor(context, context.step - 1, null, currentOrganizationId());
  const output = current.agentOutput as V2Output & { warnings?: string[] };
  const check = checkEditedV2Text(context.agent as "v2FirstTouch" | "v2FollowUp", output, text, record.company_knowledge, record.person.first_name, followUpContext(record));
  if (check.errors.length) throw new IntelligenceError(check.errors.join(" "));
  const agentOutput = { ...output, edited: { by: editedBy, at: new Date().toISOString(), staleExcerpts: check.staleExcerpts } };
  const provenance: Provenance = { model: current.model, agentPromptVersion: current.agentPromptVersion, profileVersion: current.profileVersion,
    executionId: current.executionId, taskPromptVersion: current.taskPromptVersion };
  return storeDraft(context, text, evidence, replace, { provenance, editedBy, agentOutput,
    status: context.strategy.mode === "automatic" ? "needs_review" : "ready" });
}

async function storeDraft(context: Context, content: { subject: string; body: string }, evidence: string[], replace: boolean,
  options: { claimId?: string; provenance: Provenance; editedBy?: string | null; agentOutput?: unknown; status?: "preview_only" | "ready" | "needs_review" }) {
  if (context.purpose !== "live") throw new Error("A preview is stored with storePreview.");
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
      ...(options.agentOutput !== undefined ? { agentOutput: options.agentOutput as never } : {}),
      status: options.status ?? writtenDraftStatus(fresh.strategy.mode, fresh.evidence.approvedResearch, evidence.length),
      cacheKey: context.key, strategyRevision: context.strategy.revision, generatedAt: now, lastError: null, nextAttemptAt: null, updatedAt: now };
    const [row] = options.claimId
      ? await tx.update(outreachEmailDrafts).set(values)
        .where(and(eq(outreachEmailDrafts.id, options.claimId), eq(outreachEmailDrafts.status, "generating"))).returning()
      : await tx.insert(outreachEmailDrafts).values({ ...values, organizationId: currentOrganizationId(), id: randomUUID(),
        campaignId: context.campaign.id, leadId: context.lead.id, step: context.step, agent: context.writer }).returning();
    if (!row) throw new IntelligenceError("This generation was replaced. Reload the preview.", 409);
    return { row, legacy: (versions: PersonalizedDraft[] | null) => updateDraftHistory(versions, legacy(toDraft(row))) };
  });
}

/**
 * A preview sample: stored as `preview_only` beside (never instead of) the live
 * draft. Older samples of the step are retired; the lead, its live drafts and
 * its legacy copy are not touched, and nothing is scheduled.
 */
async function storePreview(context: Context, content: { subject: string; body: string }, evidence: string[],
  options: { claimId?: string; provenance: Provenance; agentOutput: unknown }): Promise<DraftRecord> {
  if (context.purpose !== "preview") throw new Error("storePreview is for previews only.");
  return db.transaction(async (tx) => {
    const now = new Date();
    await tx.update(outreachEmailDrafts).set({ status: "superseded", updatedAt: now }).where(and(inOrg(outreachEmailDrafts),
      eq(outreachEmailDrafts.leadId, context.lead.id), eq(outreachEmailDrafts.step, context.step), eq(outreachEmailDrafts.status, "preview_only"),
      options.claimId ? sql`${outreachEmailDrafts.id} <> ${options.claimId}` : undefined));
    const values = { ...content, evidence, ...options.provenance, editedBy: null, agentOutput: options.agentOutput as never, status: "preview_only" as const,
      cacheKey: context.key, strategyRevision: context.strategy.revision, generatedAt: now, lastError: null, nextAttemptAt: null, updatedAt: now };
    const [row] = options.claimId
      ? await tx.update(outreachEmailDrafts).set(values)
        .where(and(inOrg(outreachEmailDrafts), eq(outreachEmailDrafts.id, options.claimId), eq(outreachEmailDrafts.status, "generating"))).returning()
      : await tx.insert(outreachEmailDrafts).values({ ...values, organizationId: currentOrganizationId(), id: randomUUID(),
        campaignId: context.campaign.id, leadId: context.lead.id, step: context.step, agent: context.writer }).returning();
    if (!row) throw new IntelligenceError("This preview was replaced. Reload it.", 409);
    return toDraft(row);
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
export async function draftForCampaignSend(context: Context): Promise<SendPreparation> {
  if (context.v2) return v2DraftForSend(context);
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

export type SendPreparation = { draft: DraftRecord | null; hold: OutreachHoldReason | null;
  /** V2: the stage is not due yet; the scheduler parks the lead until then (no hold). */
  waitUntil?: Date };

/**
 * The V2 send gate, before any model work: the stage must be due in its
 * window (a closed window is a review, never a catch-up send), the run must
 * be live (a preview never sends), nothing may be in flight, and the draft
 * must still pass the V2 text checks it was approved under.
 */
async function v2DraftForSend(context: Context): Promise<SendPreparation> {
  const v2 = context.v2!;
  if (v2.timing.status === "hold") return { draft: null, hold: "date_missing" };
  if (v2.timing.status === "missed") return { draft: null, hold: "schedule_missed" };
  if (v2.timing.status === "wait") return { draft: null, hold: null, waitUntil: v2.timing.dueAt };
  if (v2.pendingSend) return { draft: null, hold: null };
  if (v2.mode === "preview") return { draft: null, hold: "preview_only" };
  if (context.draft?.status === "needs_review" || v2.declined) return { draft: null, hold: "needs_review" };
  // A V2 email is written when it is due in either mode (nothing is written ahead): manual approval only
  // means the written email then waits for a person, so the decision to write is the automatic one.
  const decision = sendDecision({ strategy: context.draft ? context.strategy : { ...context.strategy, mode: "automatic" }, eligible: context.eligible,
    ready: context.ready, draft: context.draft, failures: context.failures, retryAt: context.retryAt });
  let draft = context.draft;
  if (decision === "generate") {
    if (context.generating) return { draft: null, hold: null };
    try {
      draft = await generatePersonalized(context, "all", currentOrganizationId(), AbortSignal.timeout(55000));
    } catch (error) {
      // An agent decision, or research out of attempts: a person's (422), never retried here.
      if (error instanceof V2HeldError || (error instanceof IntelligenceError && error.status === 422)) return { draft: null, hold: "needs_review" };
      if (error instanceof IntelligenceError && error.status === 409) return { draft: null, hold: v2.research_ready ? null : "research_pending" };
      return { draft: null, hold: context.failures + 1 >= MAX_AUTOMATIC_ATTEMPTS ? "needs_review" : "generation_failed" };
    }
    if (draft.status === "needs_review") return { draft: null, hold: "needs_review" };
    if (!canSendPersonalized(context.strategy, draft)) return { draft: null, hold: "awaiting_approval" };
  } else if (decision !== null) {
    return { draft: null, hold: decision };
  }
  if (!draft) return { draft: null, hold: "awaiting_approval" };
  return v2SendCheck(context, draft) ? { draft, hold: null } : { draft: null, hold: "needs_review" };
}

/** A follow-up's place in the sequence and what was sent before it, for the format checks on an edit or a send. */
function followUpContext(record: V2Record) {
  const sequence = record.state.sequence ?? null;
  return sequence !== null && sequence >= 1 ? { sequence, sentBodies: sentBodiesBefore(record, sequence) } : null;
}

/** The stored text re-checked against its audit and the record's signature and footer at send time. */
function v2SendCheck(context: Context, draft: DraftRecord) {
  const output = draft.agentOutput as (V2Output & { warnings?: string[] }) | null | undefined;
  if (!output?.history_draft) return false;
  const record = v2RecordFor(context, context.step - 1, null, currentOrganizationId());
  return checkEditedV2Text(context.agent as "v2FirstTouch" | "v2FollowUp", output, { subject: draft.subject, body: draft.body }, record.company_knowledge, record.person.first_name,
    followUpContext(record)).errors.length === 0;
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

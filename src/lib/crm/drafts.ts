import { approvedCampaignReplyBrief } from "@/lib/outreach/intelligence/reply";
import { schedulingReplyContext } from "@/lib/scheduling/replyContext";
import { and, asc, count, desc, eq, inArray, isNull } from "drizzle-orm";
import { messageParticipants } from "./participants";
import { PERSON_RECIPIENTS, resolveDraftRecipients, type DraftRecipients } from "./draftRecipients";
import { formatAiInstructions } from "./ai/instructions";
import { db } from "@/lib/db";
import { companies, people } from "@/lib/leads/schema";
import { generateCrmDraft, type DraftCompletion, type DraftRevisionRequest, type GenerateCrmDraftInput } from "./ai/draft";
import { loadCallContextMessages } from "./callHistory";
import { bookingPageSlots } from "./calendarSlots.server";
import { ensureWritingPlaybook } from "./writingPlaybook";
import { draftNow, loadDraftNow, loadDraftSender } from "./draftSender";
import { AUTO_REPLY_HOLD_MS, isAppliedClassificationStatus } from "./autoFollowUpRules";
import { appendCrmEvent } from "./events";
import { retrieveKnowledge } from "./knowledge";
import { isPersonDoNotContact } from "./policies";
import {
  CrmConflictError,
  CrmNotFoundError,
  type CrmTransaction,
  withCrmTransaction,
} from "./repository";
import { draftInOrg, lockCrmRecord } from "./records";
import {
  openMeetingStartAtInTransaction,
  releaseStepRunDraftLinks,
  rescheduleMeetingStepsInTransaction,
} from "./sequences";
import { currentStageMoveInTransaction } from "./stageMove";
import { STEP_CHANNEL_FALLBACK_LABELS } from "./stepChannel";
import { resolveStepConversationInTransaction, type ResolvedStepConversation } from "./stepChannel.server";
import {
  crmClassifications,
  crmConversationMessages,
  crmConversations,
  crmDraftKnowledgeCitations,
  crmDrafts,
  crmRecords,
  crmSequenceRuns,
  crmSequences,
  crmSequenceStepRuns,
  crmSequenceSteps,
  crmSettings,
  crmSubcategories,
} from "./schema";
import { assertCurrentCrmContext } from "./stateMachine";
import { emailitReplyContext } from "@/lib/outreach/emailit/replyContext";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { isSuppressed, suppressEmailOutreachInTransaction } from "@/lib/outreach/suppression";
import { SchedulingError } from "@/lib/scheduling/adapters";
import { fallbackDraftIssues, planV2Reply, v2ReplyGuard, type ReplyPlan } from "@/lib/outreach/v2/reply";
import {
  buildV2ReplyRecord, pendingBooking, runV2CalendarOperation, runV2ReplyAgent, v2ReplyScope,
  type V2ReplyContext, type V2ReplyScope,
} from "@/lib/outreach/v2/reply.server";
import { storableV2Output } from "@/lib/outreach/v2/persist";
import type { V2RunResult } from "@/lib/outreach/v2/engine.server";
import type { Eligibility } from "@/lib/outreach/v2/actions";
import { setPersonDoNotContactInTransaction } from "./policies";

export type CrmDraft = typeof crmDrafts.$inferSelect;


type PreparedDraft = {
  draft: CrmDraft;
  promptInput: GenerateCrmDraftInput;
};

function scalarAttributes(raw: Record<string, unknown> | null | undefined) {
  return Object.fromEntries(Object.entries(raw ?? {}).filter((entry): entry is [string, string | number | boolean | null] => {
    const value = entry[1];
    return value === null || ["string", "number", "boolean"].includes(typeof value);
  }));
}

/**
 * Everything a draft prompt needs that does not come from a sequence step.
 * Shared by the sequence path and the no-sequence fallback so both send the
 * model the same picture of the person and the thread.
 */
async function loadDraftSubject(
  tx: CrmTransaction,
  record: Awaited<ReturnType<typeof lockCrmRecord>>,
  conversationId: string,
  knowledge: { query: string; knowledgeTags: string[] },
  /**
   * More conversations of the record whose messages the model reads beside
   * this one's: a step switched to the other channel (stepChannel.ts) also
   * sees the exchange on the run's own conversation.
   */
  alsoConversationIds: readonly string[] = [],
) {
  const [profile] = await tx
    .select({ person: people, company: companies })
    .from(people)
    .leftJoin(companies, eq(companies.id, people.companyId))
    .where(and(inOrg(people), eq(people.id, record.personId)))
    .limit(1);
  if (!profile) throw new CrmNotFoundError("Person", record.personId);

  const messages = await tx
    .select()
    .from(crmConversationMessages)
    .where(inArray(crmConversationMessages.conversationId, [...new Set([conversationId, ...alsoConversationIds])]))
    .orderBy(asc(crmConversationMessages.sentAt), asc(crmConversationMessages.id));
  // A WhatsApp conversation also gets the lead's recent call summaries.
  const calls = messages[0]?.channel === "whatsapp"
    ? await loadCallContextMessages(tx, record.personId)
    : [];

  const [subcategory] = record.subcategoryId
    ? await tx.select().from(crmSubcategories).where(eq(crmSubcategories.id, record.subcategoryId)).limit(1)
    : [];
  const [classification] = await tx
    .select()
    .from(crmClassifications)
    .where(and(
      eq(crmClassifications.crmRecordId, record.id),
      inArray(crmClassifications.status, ["auto_applied", "accepted", "overridden"]),
    ))
    .orderBy(desc(crmClassifications.createdAt))
    .limit(1);

  const retrieved = await retrieveKnowledge(tx, knowledge);
  const stageMove = await currentStageMoveInTransaction(tx, record);
  const [conversation] = await tx
    .select({ channel: crmConversations.channel, accountRef: crmConversations.accountRef, threadId: crmConversations.providerThreadId })
    .from(crmConversations)
    .where(eq(crmConversations.id, conversationId))
    .limit(1);
  const sender = conversation ? await loadDraftSender(tx, conversation) : null;
  const now = await loadDraftNow();
  const meetingStartAt = await openMeetingStartAtInTransaction(tx, record.id);
  const meeting = meetingStartAt ? draftNow(meetingStartAt, now.timeZone) : null;
  const [settings] = await tx
    .select({ draftInstructions: crmSettings.draftInstructions, bookingUrl: crmSettings.bookingUrl })
    .from(crmSettings)
    .where(eq(crmSettings.pipelineId, record.pipelineId))
    .limit(1);

  const scheduling = await schedulingReplyContext(tx, record.id);
  // Two-option close: free times from the Cal.com booking page, unless a scheduling provider handles times or a meeting is booked.
  const availableSlots = !scheduling && !meeting ? await bookingPageSlots(settings?.bookingUrl, now.timeZone) : [];
  const campaignBrief = await approvedCampaignReplyBrief(record.personId, conversation?.threadId ?? null);
  return {
    knowledge: retrieved.entries,
    campaignSummary: await emailitReplyContext(conversation?.threadId ?? null),
    person: {
      id: profile.person.id,
      fullName: profile.person.fullName,
      firstName: profile.person.firstName,
      lastName: profile.person.lastName,
      email: profile.person.email,
      linkedinUrl: profile.person.linkedinUrl,
      title: profile.person.title,
      attributes: scalarAttributes(profile.person.raw),
    },
    company: profile.company ? {
      id: profile.company.id,
      name: profile.company.name,
      domain: profile.company.domain,
      linkedinUrl: profile.company.linkedinUrl,
      attributes: scalarAttributes(profile.company.raw),
    } : null,
    recentConversation: [
      ...messages.map((message) => ({
        id: message.id,
        channel: message.channel,
        direction: message.direction,
        sentAt: message.sentAt,
        subject: message.subject,
        bodyText: message.bodyText,
        participants: messageParticipants(message),
      })),
      ...calls,
    ],
    acceptedClassification: {
      categoryKey: record.categoryKey ?? "other",
      subcategoryKey: subcategory?.key ?? null,
      // After a stage move the classifier's reasoning describes the old
      // stage ("they asked for a meeting"); the move is what the brief is.
      reasoning: stageMove
        ? `A person moved this record to ${stageMove.stage}; see stageChange.`
        : classification?.reasoning?.trim() || "Human-approved CRM classification",
    },
    stageChange: stageMove,
    instructions: [formatAiInstructions(settings?.draftInstructions), scheduling?.instructions, campaignBrief].filter(Boolean).join("\n") || null,
    bookingLink: scheduling ? Boolean(scheduling.link) : Boolean(settings?.bookingUrl?.trim()),
    sender,
    now,
    meeting,
    availableSlots,
    mergeVariables: {
      first_name: profile.person.firstName,
      last_name: profile.person.lastName,
      full_name: profile.person.fullName,
      company_name: profile.company?.name ?? null,
    },
  };
}

// The worker drafts a step that is waiting for one; a reviewer may also redraft
// one whose draft is already ready (awaiting_review). The worker must never do
// the latter, or a retried job would overwrite a draft someone is reviewing.
const DRAFTABLE_STEP_STATUSES = ["scheduled", "drafting", "failed"];
const REDRAFTABLE_STEP_STATUSES = [...DRAFTABLE_STEP_STATUSES, "awaiting_review"];

async function loadDraftContext(
  tx: CrmTransaction,
  stepRunId: string,
  regenerating = false,
): Promise<PreparedDraft> {
  const [scope] = await tx
    .select({
      stepRun: crmSequenceStepRuns,
      step: crmSequenceSteps,
      run: crmSequenceRuns,
      conversation: crmConversations,
    })
    .from(crmSequenceStepRuns)
    .innerJoin(crmSequenceSteps, eq(crmSequenceSteps.id, crmSequenceStepRuns.sequenceStepId))
    .innerJoin(crmSequenceRuns, eq(crmSequenceRuns.id, crmSequenceStepRuns.sequenceRunId))
    .innerJoin(crmConversations, eq(crmConversations.id, crmSequenceRuns.conversationId))
    .where(and(inOrg(crmSequenceRuns), inOrg(crmConversations), eq(crmSequenceStepRuns.id, stepRunId)))
    .limit(1)
    .for("update");
  if (!scope) throw new CrmNotFoundError("CRM sequence step run", stepRunId);
  if (scope.run.status !== "active") throw new CrmConflictError("Sequence run is not active");
  if (!(regenerating ? REDRAFTABLE_STEP_STATUSES : DRAFTABLE_STEP_STATUSES).includes(scope.stepRun.status)) {
    throw new CrmConflictError(`Cannot generate a draft for a step that is ${scope.stepRun.status.replace(/_/g, " ")}`);
  }

  const record = await lockCrmRecord(tx, scope.run.crmRecordId);
  assertCurrentCrmContext(record, {
    contextVersion: scope.stepRun.expectedContextVersion,
    latestInboundMessageId: scope.run.triggerMessageId,
  });
  if (await isPersonDoNotContact(tx, record.personId)) {
    throw new CrmConflictError("This Person is globally marked Do Not Contact");
  }
  if (record.lastInboundAt && record.lastInboundAt > scope.run.lastInboundAtStart) {
    throw new CrmConflictError("A newer inbound reply interrupted this sequence step");
  }

  let [draft] = scope.stepRun.draftId
    ? await tx.select().from(crmDrafts).where(eq(crmDrafts.id, scope.stepRun.draftId)).limit(1).for("update")
    : [];
  if (draft && regenerating && !["awaiting_review", "failed"].includes(draft.status)) {
    throw new CrmConflictError(`Cannot regenerate a ${draft.status} draft`);
  }
  if (draft && v2ClaimHeld(draft)) throw new CrmConflictError("This reply is already being written");

  // Where the message goes: a draft already written keeps its conversation; a
  // new one goes on the run's, or for an 'other' step on the person's other
  // channel when they have a usable one (stepChannel.ts).
  let conversation = scope.conversation;
  let resolved: ResolvedStepConversation | null = null;
  if (draft) {
    if (draft.conversationId !== scope.conversation.id) {
      const [own] = await tx.select().from(crmConversations)
        .where(and(inOrg(crmConversations), eq(crmConversations.id, draft.conversationId), eq(crmConversations.crmRecordId, record.id)))
        .limit(1);
      if (!own) throw new CrmNotFoundError("CRM conversation", draft.conversationId);
      conversation = own;
    }
  } else {
    resolved = await resolveStepConversationInTransaction(tx, {
      record,
      runConversation: scope.conversation,
      stepChannel: scope.step.channel,
    });
    conversation = resolved.conversation;
  }
  const switchedChannel = conversation.id !== scope.conversation.id && conversation.channel !== scope.conversation.channel
    ? { from: scope.conversation.channel, to: conversation.channel }
    : null;

  const subject = await loadDraftSubject(tx, record, conversation.id, {
    query: [scope.step.name, scope.step.aiInstructions, scope.step.bodyTemplate].filter(Boolean).join(" "),
    knowledgeTags: scope.step.knowledgeTags,
  }, [scope.conversation.id]);
  const [{ totalSteps } = { totalSteps: 0 }] = await tx
    .select({ totalSteps: count() })
    .from(crmSequenceSteps)
    .where(eq(crmSequenceSteps.sequenceVersionId, scope.step.sequenceVersionId));

  const now = new Date();
  if (!draft) {
    await releaseStepRunDraftLinks(tx, scope.stepRun.id);
    [draft] = await tx.insert(crmDrafts).values({
      crmRecordId: record.id,
      conversationId: conversation.id,
      replyForMessageId: scope.step.stepType === "reply" ? scope.run.triggerMessageId : null,
      sequenceStepRunId: scope.stepRun.id,
      expectedContextVersion: record.contextVersion,
      channel: conversation.channel,
      status: "generating",
    }).returning();
    if (!draft) throw new Error("CRM draft insert did not return a row");
    await tx.update(crmSequenceStepRuns).set({
      status: "drafting",
      draftId: draft.id,
      attemptCount: scope.stepRun.attemptCount + 1,
      lastError: null,
      updatedAt: now,
    }).where(eq(crmSequenceStepRuns.id, scope.stepRun.id));
    if (resolved && scope.step.channel === "other") {
      await appendCrmEvent(tx, {
        personId: record.personId,
        crmRecordId: record.id,
        pipelineId: record.pipelineId,
        eventType: resolved.fallbackReason ? "sequence.step_channel_fallback" : "sequence.step_channel_switched",
        actorType: "system",
        fromData: { conversationId: scope.conversation.id, channel: scope.conversation.channel },
        toData: { conversationId: conversation.id, channel: conversation.channel, draftId: draft.id, stepRunId: scope.stepRun.id },
        meta: resolved.fallbackReason
          ? { requested: "other", reason: resolved.fallbackReason, explanation: STEP_CHANNEL_FALLBACK_LABELS[resolved.fallbackReason] }
          : { requested: "other", created: resolved.decision.use === "create" },
        contextVersion: record.contextVersion,
      });
    }
  } else {
    [draft] = await tx.update(crmDrafts).set({
      status: "generating",
      error: null,
      revision: draft.revision + 1,
      expectedContextVersion: record.contextVersion,
      updatedAt: now,
    }).where(eq(crmDrafts.id, draft.id)).returning();
    await tx.update(crmSequenceStepRuns).set({
      status: "drafting",
      attemptCount: scope.stepRun.attemptCount + 1,
      lastError: null,
      updatedAt: now,
    }).where(eq(crmSequenceStepRuns.id, scope.stepRun.id));
  }

  return {
    draft: draft!,
    promptInput: {
      channel: conversation.channel,
      switchedChannel,
      sequenceStep: {
        id: scope.step.id,
        name: scope.step.name,
        position: scope.step.position,
        stepType: scope.step.stepType,
        subjectTemplate: scope.step.subjectTemplate,
        bodyTemplate: scope.step.bodyTemplate,
        aiInstructions: scope.step.aiInstructions,
        knowledgeTags: scope.step.knowledgeTags,
      },
      ...subject,
      totalSteps: Number(totalSteps) || null,
    },
  };
}

/** The draft's ids, for its Langfuse trace. */
function draftTrace(prepared: PreparedDraft) {
  return { metadata: { crmDraftId: prepared.draft.id, crmRecordId: prepared.draft.crmRecordId } };
}

async function finishGeneratedDraft(
  prepared: PreparedDraft,
  generated: Awaited<ReturnType<typeof generateCrmDraft>>,
  /**
   * personRequested: a person asked for this draft (Regenerate), so it waits for them.
   * forceReview: a V2 reply that may not go out on its own (review, preview, fallback).
   */
  options: { personRequested?: boolean; forceReview?: boolean } = {},
): Promise<CrmDraft> {
  return withCrmTransaction(async (tx) => {
    const [draft] = await tx.select().from(crmDrafts)
      .where(and(draftInOrg(), eq(crmDrafts.id, prepared.draft.id))).limit(1).for("update");
    if (!draft) throw new CrmNotFoundError("CRM draft", prepared.draft.id);
    const record = await lockCrmRecord(tx, draft.crmRecordId);
    if (draft.status !== "generating" || draft.revision !== prepared.draft.revision) {
      throw new CrmConflictError("Draft generation was superseded by a newer revision");
    }
    assertCurrentCrmContext(record, { contextVersion: draft.expectedContextVersion });

    let recipients: DraftRecipients = PERSON_RECIPIENTS;
    if (draft.channel === "email") {
      const [conversation] = await tx.select({ accountRef: crmConversations.accountRef }).from(crmConversations)
        .where(and(inOrg(crmConversations), eq(crmConversations.id, draft.conversationId))).limit(1);
      recipients = resolveDraftRecipients({
        addressTo: generated.addressTo,
        personEmail: prepared.promptInput.person.email ?? null,
        mailbox: conversation?.accountRef ?? null,
        stepType: prepared.promptInput.sequenceStep.stepType,
        conversation: prepared.promptInput.recentConversation,
      });
    }

    const now = new Date();
    const [updated] = await tx.update(crmDrafts).set({
      subject: generated.subject,
      aiBodyText: generated.bodyText,
      aiBodyHtml: generated.bodyHtml,
      toEmail: recipients.toEmail,
      ccEmails: recipients.ccEmails,
      editedBodyText: null,
      editedBodyHtml: null,
      status: "awaiting_review",
      provider: generated.provider,
      model: generated.model,
      request: generated.request,
      response: generated.response && typeof generated.response === "object"
        ? generated.response as Record<string, unknown>
        : { value: generated.response },
      error: null,
      updatedAt: now,
    }).where(eq(crmDrafts.id, draft.id)).returning();
    if (!updated) throw new Error("Generated CRM draft update did not return a row");

    await tx.delete(crmDraftKnowledgeCitations).where(eq(crmDraftKnowledgeCitations.draftId, draft.id));
    const knowledge = generated.prompt.snapshot.knowledge;
    if (Array.isArray(knowledge) && knowledge.length) {
      const citations = knowledge.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const value = item as Record<string, unknown>;
        if (
          typeof value.documentVersionId !== "string"
          || typeof value.excerpt !== "string"
          || typeof value.excerptHash !== "string"
        ) return [];
        return [{
          draftId: draft.id,
          documentVersionId: value.documentVersionId,
          excerpt: value.excerpt,
          excerptHash: value.excerptHash,
          rank: String(typeof value.rank === "number" ? value.rank : 0),
        }];
      });
      if (citations.length) await tx.insert(crmDraftKnowledgeCitations).values(citations);
    }
    let autoSendAt: Date | null = null;
    if (draft.sequenceStepRunId) {
      await tx.update(crmSequenceStepRuns).set({ status: "awaiting_review", lastError: null, updatedAt: now })
        .where(eq(crmSequenceStepRuns.id, draft.sequenceStepRunId));
      // A step of a sequence that sends it on its own goes to the sender, not
      // to a person — unless a person asked for this rewrite, in which case
      // they are reviewing it already. Follow-ups go at once (their delay is
      // behind them); the immediate reply after AUTO_REPLY_HOLD_MS, and only
      // when it answers the latest inbound on a stage that was applied — a
      // classification held for review stays a person's.
      if (!options.personRequested && !options.forceReview) {
        const [scope] = await tx.select({
          stepType: crmSequenceSteps.stepType,
          autoSendFollowUps: crmSequences.autoSendFollowUps,
          autoSendReply: crmSequences.autoSendReply,
        })
          .from(crmSequenceStepRuns)
          .innerJoin(crmSequenceSteps, eq(crmSequenceSteps.id, crmSequenceStepRuns.sequenceStepId))
          .innerJoin(crmSequenceRuns, eq(crmSequenceRuns.id, crmSequenceStepRuns.sequenceRunId))
          .innerJoin(crmSequences, eq(crmSequences.id, crmSequenceRuns.sequenceId))
          .where(and(inOrg(crmSequenceRuns), eq(crmSequenceStepRuns.id, draft.sequenceStepRunId))).limit(1);
        if (scope?.stepType === "follow_up" && scope.autoSendFollowUps) {
          autoSendAt = now;
        } else if (
          scope?.stepType === "reply" && scope.autoSendReply
          && draft.replyForMessageId && draft.replyForMessageId === record.latestInboundMessageId
        ) {
          const [classification] = await tx.select({ status: crmClassifications.status }).from(crmClassifications)
            .where(and(
              eq(crmClassifications.crmRecordId, record.id),
              eq(crmClassifications.messageId, draft.replyForMessageId),
            ))
            .orderBy(desc(crmClassifications.createdAt)).limit(1);
          if (isAppliedClassificationStatus(classification?.status)) {
            autoSendAt = new Date(now.getTime() + AUTO_REPLY_HOLD_MS);
          }
        }
      }
    }
    if (autoSendAt) {
      // Off the person's desk: it waits for its account's turn (and a reply
      // for its hold) in autoFollowUps.ts, where "Review before sending" can
      // still stop it.
      await tx.update(crmDrafts).set({ autoSendAt }).where(eq(crmDrafts.id, draft.id));
      await tx.update(crmRecords).set({ workflowState: "waiting", nextActionAt: null, updatedAt: now })
        .where(eq(crmRecords.id, record.id));
    } else {
      // The draft is what the person has to act on, so it is due now.
      await tx.update(crmRecords).set({ workflowState: "action_required", nextActionAt: now, updatedAt: now })
        .where(eq(crmRecords.id, record.id));
    }
    await appendCrmEvent(tx, {
      personId: record.personId,
      crmRecordId: record.id,
      pipelineId: record.pipelineId,
      eventType: "draft.generated",
      actorType: "ai",
      toData: { draftId: draft.id, revision: updated.revision, sequenceStepRunId: draft.sequenceStepRunId },
      meta: {
        provider: generated.provider,
        model: generated.model,
        ...(prepared.promptInput.revision ? { reviewerFeedback: prepared.promptInput.revision.reviewerFeedback } : {}),
        ...(autoSendAt ? { autoSend: true, autoSendAt: autoSendAt.toISOString() } : {}),
      },
      contextVersion: record.contextVersion,
    });
    return autoSendAt ? { ...updated, autoSendAt } : updated;
  });
}

/** Fails the draft's generation; a revision a newer run took over is left to that run. */
async function failDraftGeneration(draftId: string, error: unknown, revision?: number): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  await withCrmTransaction(async (tx) => {
    const [draft] = await tx.select().from(crmDrafts)
      .where(and(draftInOrg(), eq(crmDrafts.id, draftId))).limit(1).for("update");
    if (!draft || draft.status !== "generating" || (revision !== undefined && draft.revision !== revision)) return;
    const record = await lockCrmRecord(tx, draft.crmRecordId);
    const now = new Date();
    await tx.update(crmDrafts).set({ status: "failed", error: message, updatedAt: now }).where(eq(crmDrafts.id, draft.id));
    if (draft.sequenceStepRunId) {
      await tx.update(crmSequenceStepRuns).set({ status: "failed", lastError: message, updatedAt: now })
        .where(eq(crmSequenceStepRuns.id, draft.sequenceStepRunId));
    }
    await tx.update(crmRecords).set({ workflowState: "error", nextActionAt: null, updatedAt: now })
      .where(eq(crmRecords.id, record.id));
    await appendCrmEvent(tx, {
      personId: record.personId, crmRecordId: record.id, pipelineId: record.pipelineId,
      eventType: "draft.failed", actorType: "ai", toData: { draftId: draft.id },
      meta: { error: message }, contextVersion: record.contextVersion,
    });
  });
}

/**
 * Writes a prepared draft. An email reply on a V2 enrollment's thread goes to
 * Agent 04 (outreach/v2/reply*.ts); everything else to the CRM writer, as before.
 */
async function writeDraft(
  prepared: PreparedDraft,
  revision: DraftRevisionRequest | null,
  dependencies: { complete?: DraftCompletion },
  options: { personRequested?: boolean },
): Promise<CrmDraft> {
  const v2 = prepared.draft.channel === "email" && prepared.promptInput.sequenceStep.stepType === "reply" && prepared.draft.replyForMessageId
    ? await v2ScopeForDraft(prepared) : null;
  if (!v2) {
    const generated = await generateCrmDraft({ ...prepared.promptInput, revision, trace: draftTrace(prepared) }, dependencies);
    return finishGeneratedDraft(prepared, generated, options);
  }
  return writeV2Reply(prepared, v2, revision, dependencies, options);
}

async function v2ScopeForDraft(prepared: PreparedDraft) {
  const [conversation] = await db.select({ threadId: crmConversations.providerThreadId }).from(crmConversations)
    .where(and(inOrg(crmConversations), eq(crmConversations.id, prepared.draft.conversationId))).limit(1);
  const scope = prepared.promptInput.person.id ? await v2ReplyScope(prepared.promptInput.person.id, conversation?.threadId ?? null) : null;
  return scope ? { scope, threadId: conversation?.threadId ?? null } : null;
}

/** A V2 reply run holds this draft (claimed under three minutes ago): no second run may take it over. */
const V2_CLAIM_MS = 3 * 60_000;
function v2ClaimHeld(draft: Pick<CrmDraft, "status" | "response">) {
  const at = (draft.response as { v2Claim?: { at?: string } } | null)?.v2Claim?.at;
  return draft.status === "generating" && Boolean(at) && Date.now() - Date.parse(at!) < V2_CLAIM_MS;
}

/** The most rounds a reply may take: one calendar operation, then the reply about it. */
const V2_REPLY_ROUNDS = 2;

/**
 * Agent 04 on one inbound. The shared guards run first (no model, no draft
 * for an opted-out, suppressed or blocked person); then the agent decides
 * and planV2Reply says what that decision may do. A calendar operation runs
 * through the gateway and the agent is asked once more with the result. Any
 * failure of the agent falls back to the CRM writer, held for review.
 */
async function writeV2Reply(
  prepared: PreparedDraft,
  v2: { scope: V2ReplyScope; threadId: string | null },
  revision: DraftRevisionRequest | null,
  dependencies: { complete?: DraftCompletion },
  options: { personRequested?: boolean },
): Promise<CrmDraft> {
  const personId = v2.scope.personId;
  const email = prepared.promptInput.person.email ?? null;
  const [inbound] = await db.select({ bodyText: crmConversationMessages.bodyText }).from(crmConversationMessages)
    .where(eq(crmConversationMessages.id, prepared.draft.replyForMessageId!)).limit(1);
  const guard = v2ReplyGuard({
    doNotContact: await isPersonDoNotContact(db, personId),
    addressSuppressed: email ? await isSuppressed(email) : false,
    enrollmentStatus: v2.scope.enrollmentStatus,
    latestText: inbound?.bodyText ?? null,
  });
  if (guard) {
    return settleV2Decision(prepared, guard === "opt_out" ? { kind: "suppress" } : { kind: "review", reason: `blocked before the agent: ${guard}` },
      null, null, { guard });
  }

  const load = () => buildV2ReplyRecord({ scope: v2.scope, recordId: prepared.draft.crmRecordId, conversationId: prepared.draft.conversationId,
    threadId: v2.threadId, inboundMessageId: prepared.draft.replyForMessageId!, feedback: revision?.reviewerFeedback ?? null });
  let context: V2ReplyContext;
  try {
    context = await load();
  } catch (error) {
    return writeV2Fallback(prepared, null, revision, dependencies, error);
  }
  if (await pendingBooking(prepared.draft.crmRecordId)) {
    return settleV2Decision(prepared, { kind: "review", reason: "A booking awaits the provider's confirmation; reconcile it first." }, null, context, {});
  }
  // One agent run per inbound: claim this revision. A run that took the draft over while we
  // prepared wins (our claim finds a newer revision); one that comes later is refused at
  // prepare while our claim is fresh (v2ClaimHeld).
  const claimed = await db.update(crmDrafts).set({ response: { v2Claim: { at: new Date().toISOString() } }, updatedAt: new Date() })
    .where(and(draftInOrg(), eq(crmDrafts.id, prepared.draft.id), eq(crmDrafts.status, "generating"), eq(crmDrafts.revision, prepared.draft.revision)))
    .returning({ id: crmDrafts.id });
  if (!claimed.length) throw new CrmConflictError("Draft generation was superseded by a newer revision");
  for (let round = 0; round < V2_REPLY_ROUNDS; round += 1) {
    let result: V2RunResult;
    try {
      result = await runV2ReplyAgent(context, personId);
    } catch (error) {
      return writeV2Fallback(prepared, context, revision, dependencies, error);
    }
    const { plan, eligibility } = planV2Reply(result.output, context.record, { automaticBooking: context.automaticBooking, proposal: context.proposal, now: new Date() });
    if (plan.kind !== "availability" && plan.kind !== "book" && plan.kind !== "cancel") {
      return settleV2Decision(prepared, plan, result, context, { eligibility, options });
    }
    if (round === V2_REPLY_ROUNDS - 1) {
      return settleV2Decision(prepared, { kind: "review", reason: `${plan.kind} asked for twice on one reply` }, result, context, { eligibility });
    }
    try {
      const refused = await runV2CalendarOperation(plan, { recordId: prepared.draft.crmRecordId, leadId: v2.scope.leadId, timezone: context.record.campaign.timezone });
      if (refused) return settleV2Decision(prepared, { kind: "review", reason: refused }, result, context, { eligibility });
    } catch (error) {
      const reason = error instanceof SchedulingError ? error.message : "The calendar operation failed.";
      return settleV2Decision(prepared, { kind: "review", reason }, result, context, { eligibility });
    }
    context = await load();
    if (plan.kind === "book" && context.record.calendar?.callback_status !== "confirmed") {
      return settleV2Decision(prepared, { kind: "review", reason: "The booking is not yet confirmed by the provider." }, result, context, { eligibility });
    }
  }
  throw new Error("unreachable");
}

/**
 * The CRM writer standing in for Agent 04. It never bypasses V2's rules: the
 * guards already ran, the draft must pass the same booking and recipient
 * checks, and it always waits for a person (no automatic send), marked
 * fallback in the draft's response.
 */
async function writeV2Fallback(
  prepared: PreparedDraft,
  context: V2ReplyContext | null,
  revision: DraftRevisionRequest | null,
  dependencies: { complete?: DraftCompletion },
  agentError: unknown,
): Promise<CrmDraft> {
  const reason = agentError instanceof Error ? agentError.message : String(agentError);
  console.warn(`[crm] V2 reply agent failed for draft ${prepared.draft.id}; using the CRM writer: ${reason}`);
  const generated = await generateCrmDraft({ ...prepared.promptInput, revision, trace: draftTrace(prepared) }, dependencies);
  const record = context?.record ?? { person: { email: prepared.promptInput.person.email ?? null }, calendar: null };
  const issues = fallbackDraftIssues({ subject: generated.subject, bodyText: generated.bodyText, toEmail: generated.addressTo ?? null },
    record as never, context?.conversationAddresses ?? []);
  if (issues.length) throw new Error(`The fallback reply failed the V2 checks: ${issues.join(" ")}`);
  return finishGeneratedDraft(prepared, {
    ...generated,
    response: { ...(generated.response && typeof generated.response === "object" ? generated.response as Record<string, unknown> : {}),
      v2: { fallback: true, agentError: reason.slice(0, 500) } },
  }, { forceReview: true });
}

/** Applies a V2 reply decision: a draft, a protective action, a deferral, a close, or a person's review. */
async function settleV2Decision(
  prepared: PreparedDraft,
  plan: ReplyPlan,
  result: V2RunResult | null,
  context: V2ReplyContext | null,
  extra: { eligibility?: Eligibility; options?: { personRequested?: boolean }; guard?: string },
): Promise<CrmDraft> {
  const stored = result ? { ...storableV2Output(result.output), warnings: result.warnings, eligibility: extra.eligibility ?? null, fallback: false } : null;
  if (plan.kind === "draft" && result?.output.history_draft) {
    const draft = result.output.history_draft;
    return finishGeneratedDraft(prepared, {
      subject: draft.Subject, bodyText: draft.Body_Text, bodyHtml: null, addressTo: null,
      provider: "openrouter", model: result.info.model ?? "v2Reply",
      request: { v2: { agent: "v2Reply", agentPromptVersion: result.info.agentPromptVersion, executionId: result.info.executionId } },
      response: { v2: stored },
      usage: undefined, prompt: { snapshot: { knowledge: [] } },
    } as unknown as Awaited<ReturnType<typeof generateCrmDraft>>, { ...extra.options, forceReview: plan.review });
  }
  const now = new Date();
  return withCrmTransaction(async (tx) => {
    const [draft] = await tx.select().from(crmDrafts).where(and(draftInOrg(), eq(crmDrafts.id, prepared.draft.id))).limit(1).for("update");
    if (!draft) throw new CrmNotFoundError("CRM draft", prepared.draft.id);
    const record = await lockCrmRecord(tx, draft.crmRecordId);
    if (draft.status !== "generating" || draft.revision !== prepared.draft.revision) throw new CrmConflictError("Draft generation was superseded by a newer revision");
    const actorRef = result?.info.model ?? "v2Reply";
    const decision = { action: result?.output.action ?? null, reasonCode: result?.output.reason_code ?? null, plan: plan.kind, guard: extra.guard ?? null };
    const response = { v2: stored, decision };
    if (plan.kind === "suppress") {
      await tx.update(crmDrafts).set({ status: "discarded", response, error: null, updatedAt: now }).where(eq(crmDrafts.id, draft.id));
      await setPersonDoNotContactInTransaction(tx, {
        personId: record.personId, reason: "The person asked to stop (reply agent)", source: "inbound_request", actorType: "ai", actorRef,
        suppressionReason: result?.output.reply_intelligence?.primary_intent === "spam_complaint" ? "complaint" : "unsubscribed", suppressionSource: "v2_reply",
      });
    } else if (plan.kind === "block_address") {
      await tx.update(crmDrafts).set({ status: "discarded", response, error: null, updatedAt: now }).where(eq(crmDrafts.id, draft.id));
      const email = prepared.promptInput.person.email;
      if (email) await suppressEmailOutreachInTransaction(tx, email, "bounced", "Hard bounce (reply agent)", "bounced", { scope: "address", personId: record.personId, source: "v2_reply" });
      await tx.update(crmRecords).set({ workflowState: "idle", nextActionAt: null, updatedAt: now }).where(eq(crmRecords.id, record.id));
    } else if (plan.kind === "defer" || plan.kind === "close") {
      await tx.update(crmDrafts).set({ status: "discarded", response, error: null, updatedAt: now }).where(eq(crmDrafts.id, draft.id));
      if (draft.sequenceStepRunId) {
        await tx.update(crmSequenceStepRuns).set({ status: "skipped", lastError: null, updatedAt: now }).where(eq(crmSequenceStepRuns.id, draft.sequenceStepRunId));
      }
      await tx.update(crmRecords).set(plan.kind === "defer"
        ? { workflowState: "waiting", nextActionAt: plan.until, updatedAt: now }
        : { workflowState: "idle", nextActionAt: null, updatedAt: now }).where(eq(crmRecords.id, record.id));
    } else {
      // A person's: the draft carries why, and the record is in Action required.
      const reason = plan.kind === "review" ? plan.reason : "The reply agent returned no usable draft.";
      await tx.update(crmDrafts).set({ status: "failed", response, error: `Needs a person: ${reason}`.slice(0, 1000), updatedAt: now }).where(eq(crmDrafts.id, draft.id));
      if (draft.sequenceStepRunId) {
        await tx.update(crmSequenceStepRuns).set({ status: "failed", lastError: reason.slice(0, 1000), updatedAt: now }).where(eq(crmSequenceStepRuns.id, draft.sequenceStepRunId));
      }
      await tx.update(crmRecords).set({ workflowState: "action_required", nextActionAt: now, updatedAt: now }).where(eq(crmRecords.id, record.id));
    }
    await appendCrmEvent(tx, {
      personId: record.personId, crmRecordId: record.id, pipelineId: record.pipelineId, eventType: "draft.v2_decision", actorType: "ai", actorRef,
      toData: { draftId: draft.id, ...decision, ...(plan.kind === "defer" ? { until: plan.until.toISOString() } : {}) },
      meta: context ? { mode: context.record.context.mode } : {}, contextVersion: record.contextVersion,
    });
    const [updated] = await tx.select().from(crmDrafts).where(eq(crmDrafts.id, draft.id)).limit(1);
    return updated!;
  });
}

/**
 * What the model is told when no sequence covers the reply.
 *
 * Every inbound reply gets a draft now, including the ones the taxonomy has no
 * playbook for ("Ok", a thumbs-up, "I'm not the right person"). Without a step
 * to follow, the thread itself is the brief.
 */
export const FALLBACK_STEP_INSTRUCTIONS = [
  "No reply playbook is configured for this conversation, so the thread is the brief.",
  "Read the whole conversation and write the reply the situation actually calls for:",
  "answer any question the person asked, acknowledge what they told us, and propose one",
  "sensible next step. Use only facts present in the conversation or the supplied",
  "knowledge — never invent product details, pricing, availability, names, dates or",
  "commitments. If the latest message is only an acknowledgement with no question, keep",
  "the reply short and low-pressure rather than manufacturing enthusiasm. If the person",
  "says they are not the right contact, thank them and ask who is.",
].join(" ");

/**
 * A follow-up that came due (dueFollowUpDrafts.ts): the draft's brief is the
 * rep's note, and it is only started while the record still waits for `dueAt`.
 */
export type ScheduledFollowUpDraft = { note: string; dueAt: Date };

const FALLBACK_DRAFT_STATUSES = ["generating", "awaiting_review", "failed"] as const;

/**
 * Prepare a draft for a record that has no active sequence step.
 *
 * Mirrors loadDraftContext, minus everything that comes from a step: the draft
 * is written with a null sequence_step_run_id (the column has always allowed
 * it) and the prompt carries a synthesized position-1 reply step.
 */
async function loadFallbackDraftContext(
  tx: CrmTransaction,
  recordId: string,
  scheduled: ScheduledFollowUpDraft | null = null,
): Promise<PreparedDraft | null> {
  const record = await lockCrmRecord(tx, recordId);
  if (scheduled) {
    // The claim, under the record's lock: still waiting for that very time,
    // and nothing (open, failed or discarded) was ever drafted at this
    // version, so a second run, or a retry after a failure, finds nothing to do.
    if (record.workflowState !== "waiting" || record.nextActionAt?.getTime() !== scheduled.dueAt.getTime()) return null;
    const [already] = await tx.select({ id: crmDrafts.id }).from(crmDrafts)
      .where(and(eq(crmDrafts.crmRecordId, record.id), eq(crmDrafts.expectedContextVersion, record.contextVersion))).limit(1);
    if (already) return null;
  }
  // Both of these are "nothing to draft", not failures — returning null keeps
  // the job from retrying three times over a record we deliberately skip.
  if (!record.latestInboundMessageId) return null;
  if (await isPersonDoNotContact(tx, record.personId)) return null;

  const [conversation] = await tx
    .select({ conversation: crmConversations })
    .from(crmConversationMessages)
    .innerJoin(crmConversations, eq(crmConversations.id, crmConversationMessages.conversationId))
    .where(eq(crmConversationMessages.id, record.latestInboundMessageId))
    .limit(1);
  if (!conversation) {
    throw new CrmNotFoundError("CRM conversation for message", record.latestInboundMessageId);
  }

  const subject = await loadDraftSubject(tx, record, conversation.conversation.id, {
    query: scheduled?.note ?? FALLBACK_STEP_INSTRUCTIONS,
    knowledgeTags: [],
  });

  const now = new Date();
  const [existing] = await tx
    .select()
    .from(crmDrafts)
    .where(and(
      eq(crmDrafts.crmRecordId, record.id),
      isNull(crmDrafts.sequenceStepRunId),
      eq(crmDrafts.expectedContextVersion, record.contextVersion),
      inArray(crmDrafts.status, [...FALLBACK_DRAFT_STATUSES]),
    ))
    .orderBy(desc(crmDrafts.createdAt))
    .limit(1)
    .for("update");

  let draft: CrmDraft | undefined;
  if (existing && v2ClaimHeld(existing)) throw new CrmConflictError("This reply is already being written");
  if (existing) {
    [draft] = await tx.update(crmDrafts).set({
      status: "generating",
      error: null,
      revision: existing.revision + 1,
      updatedAt: now,
    }).where(eq(crmDrafts.id, existing.id)).returning();
  } else {
    [draft] = await tx.insert(crmDrafts).values({
      crmRecordId: record.id,
      conversationId: conversation.conversation.id,
      replyForMessageId: record.latestInboundMessageId,
      sequenceStepRunId: null,
      expectedContextVersion: record.contextVersion,
      channel: conversation.conversation.channel,
      status: "generating",
    }).returning();
  }
  if (!draft) throw new Error("CRM fallback draft insert did not return a row");

  return {
    draft,
    promptInput: {
      channel: conversation.conversation.channel,
      sequenceStep: {
        id: null,
        name: scheduled ? "Scheduled follow-up" : "Free-form reply",
        position: 1,
        stepType: scheduled ? "follow_up" : "reply",
        subjectTemplate: null,
        bodyTemplate: null,
        // A scheduled follow-up's brief is the operator's own note.
        aiInstructions: scheduled?.note ?? FALLBACK_STEP_INSTRUCTIONS,
        knowledgeTags: [],
      },
      ...subject,
    },
  };
}

/**
 * Draft a reply for a record no sequence covers. Same generation, review and
 * failure handling as the sequence path — only the brief differs.
 */
/** The writing playbook joins Knowledge before the first draft; seeding never blocks a draft. */
async function seedWritingPlaybook() {
  try {
    await ensureWritingPlaybook(currentOrganizationId());
  } catch (error) {
    console.error("[crm] could not seed the writing playbook:", error instanceof Error ? error.message : error);
  }
}

export async function generateFallbackDraft(
  recordId: string,
  dependencies: { complete?: DraftCompletion } = {},
  revision: DraftRevisionRequest | null = null,
  scheduled: ScheduledFollowUpDraft | null = null,
): Promise<CrmDraft | null> {
  await seedWritingPlaybook();
  const prepared = await withCrmTransaction((tx) => loadFallbackDraftContext(tx, recordId, scheduled));
  if (!prepared) return null;
  try {
    return await writeDraft(prepared, revision, dependencies, {});
  } catch (error) {
    await failDraftGeneration(prepared.draft.id, error, prepared.draft.revision);
    throw error;
  }
}

/**
 * A reminder ('before_meeting' step) that came due is drafted only while its
 * meeting is still booked and ahead. Normally a cancellation or reschedule
 * re-times it already (rescheduleMeetingStepsInTransaction); this is the
 * safety net when that did not happen: the step is skipped and the run moves
 * on. Returns whether it was skipped.
 */
async function skipReminderWithoutMeeting(stepRunId: string): Promise<boolean> {
  return withCrmTransaction(async (tx) => {
    const [scope] = await tx.select({ timing: crmSequenceSteps.timing, recordId: crmSequenceRuns.crmRecordId })
      .from(crmSequenceStepRuns)
      .innerJoin(crmSequenceSteps, eq(crmSequenceSteps.id, crmSequenceStepRuns.sequenceStepId))
      .innerJoin(crmSequenceRuns, eq(crmSequenceRuns.id, crmSequenceStepRuns.sequenceRunId))
      .where(and(inOrg(crmSequenceRuns), eq(crmSequenceStepRuns.id, stepRunId)))
      .limit(1);
    if (!scope || scope.timing !== "before_meeting") return false;
    const meetingStartAt = await openMeetingStartAtInTransaction(tx, scope.recordId);
    if (meetingStartAt && meetingStartAt.getTime() > Date.now()) return false;
    await rescheduleMeetingStepsInTransaction(tx, scope.recordId, null);
    return true;
  });
}

export async function generateDraftForStep(
  stepRunId: string,
  dependencies: { complete?: DraftCompletion } = {},
  revision: DraftRevisionRequest | null = null,
  regenerating = false,
): Promise<CrmDraft> {
  if (!regenerating && await skipReminderWithoutMeeting(stepRunId)) {
    throw new CrmConflictError("The meeting this reminder was for is no longer booked or has started; the step was skipped");
  }
  await seedWritingPlaybook();
  const prepared = await withCrmTransaction((tx) => loadDraftContext(tx, stepRunId, regenerating));
  try {
    return await writeDraft(prepared, revision, dependencies, { personRequested: regenerating });
  } catch (error) {
    await failDraftGeneration(prepared.draft.id, error, prepared.draft.revision);
    throw error;
  }
}

export async function updateDraft(input: {
  draftId: string;
  revision: number;
  subject?: string | null;
  bodyText: string;
  bodyHtml?: string | null;
  actorRef?: string | null;
}): Promise<CrmDraft> {
  const bodyText = input.bodyText.trim();
  if (!bodyText) throw new Error("Draft body is required");
  return withCrmTransaction(async (tx) => {
    const [draft] = await tx.select().from(crmDrafts)
      .where(and(draftInOrg(), eq(crmDrafts.id, input.draftId))).limit(1).for("update");
    if (!draft) throw new CrmNotFoundError("CRM draft", input.draftId);
    if (draft.status !== "awaiting_review") throw new CrmConflictError("Only awaiting-review drafts can be edited");
    if (draft.revision !== input.revision) throw new CrmConflictError("Draft revision is stale");
    const record = await lockCrmRecord(tx, draft.crmRecordId);
    assertCurrentCrmContext(record, { contextVersion: draft.expectedContextVersion });
    const subject = draft.channel === "email" ? input.subject?.trim() || draft.subject : null;
    if (draft.channel === "email" && !subject) throw new Error("Email subject is required");
    const [updated] = await tx.update(crmDrafts).set({
      subject,
      editedBodyText: bodyText,
      editedBodyHtml: input.bodyHtml?.trim() || null,
      revision: draft.revision + 1,
      updatedAt: new Date(),
    }).where(eq(crmDrafts.id, draft.id)).returning();
    await appendCrmEvent(tx, {
      personId: record.personId, crmRecordId: record.id, pipelineId: record.pipelineId,
      eventType: "draft.edited", actorType: "authenticated_operator", actorRef: input.actorRef,
      fromData: { draftId: draft.id, revision: draft.revision },
      toData: { draftId: draft.id, revision: updated!.revision }, contextVersion: record.contextVersion,
    });
    return updated!;
  });
}

/**
 * Rewrite a draft. `feedback` is what the reviewer wants changed; with it the
 * model also sees the draft it is replacing (edits included, since those show
 * the direction the reviewer was already taking). Without it the same prompt
 * simply runs again.
 */
export async function regenerateDraft(
  draftId: string,
  dependencies: { complete?: DraftCompletion } = {},
  feedback: string | null = null,
): Promise<CrmDraft> {
  const [draft] = await db.select().from(crmDrafts)
    .where(and(draftInOrg(), eq(crmDrafts.id, draftId))).limit(1);
  if (!draft) throw new CrmNotFoundError("CRM draft", draftId);
  if (!["awaiting_review", "failed"].includes(draft.status)) {
    throw new CrmConflictError(`Cannot regenerate a ${draft.status} draft`);
  }
  const previousBody = (draft.editedBodyText ?? draft.aiBodyText ?? "").trim();
  const revision: DraftRevisionRequest | null = feedback?.trim() && previousBody
    ? { previousDraft: { subject: draft.subject, bodyText: previousBody }, reviewerFeedback: feedback.trim() }
    : null;
  if (draft.sequenceStepRunId) return generateDraftForStep(draft.sequenceStepRunId, dependencies, revision, true);
  // A step-less draft the AI wrote is a no-sequence fallback and can be redrafted;
  // one a human typed (createManualDraft) has no prompt to regenerate from.
  if (!draft.provider) throw new CrmConflictError("One-off manual drafts cannot be regenerated");
  const regenerated = await generateFallbackDraft(draft.crmRecordId, dependencies, revision);
  if (!regenerated) throw new CrmConflictError("This record can no longer be drafted for");
  return regenerated;
}

export async function discardDraft(input: { draftId: string; actorRef?: string | null }): Promise<CrmDraft> {
  return withCrmTransaction(async (tx) => {
    const [draft] = await tx.select().from(crmDrafts)
      .where(and(draftInOrg(), eq(crmDrafts.id, input.draftId))).limit(1).for("update");
    if (!draft) throw new CrmNotFoundError("CRM draft", input.draftId);
    if (!["awaiting_review", "failed"].includes(draft.status)) {
      throw new CrmConflictError(`Cannot discard a ${draft.status} draft`);
    }
    const record = await lockCrmRecord(tx, draft.crmRecordId);
    const [updated] = await tx.update(crmDrafts).set({ status: "discarded", updatedAt: new Date() })
      .where(eq(crmDrafts.id, draft.id)).returning();
    await appendCrmEvent(tx, {
      personId: record.personId, crmRecordId: record.id, pipelineId: record.pipelineId,
      eventType: "draft.discarded", actorType: "authenticated_operator", actorRef: input.actorRef,
      toData: { draftId: draft.id }, contextVersion: record.contextVersion,
    });
    return updated!;
  });
}

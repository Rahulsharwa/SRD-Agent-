/**
 * Automatic CRM follow-ups (and immediate replies).
 *
 * A sequence with "Send follow-ups automatically" on hands each follow-up
 * draft here instead of to a person (drafts.ts sets `auto_send_at`); one with
 * "Send the immediate reply automatically" does the same with its reply
 * draft, AUTO_REPLY_HOLD_MS after it was written, and only on a stage that
 * was applied (not one proposed for review) for the latest inbound. Every
 * few minutes (scheduler job `crm-auto-follow-ups`) this sends at most one
 * per sending mailbox (email only since LinkedIn and WhatsApp were retired), oldest
 * first, and only when that account:
 *
 * - is connected and inside its sending hours,
 * - sent no automatic follow-up within the channel's `crmFollowUpGapMinutes`
 *   (Sending rules, default 30), and
 * - for a mailbox: is past its own send gap and under its daily limit, which
 *   campaigns share — the follow-up counts as one of the day's emails, and
 *   the campaign scheduler yields a mailbox's turn to a waiting follow-up.
 *
 * So follow-ups that fall due together (say overnight) go out spread over
 * the day instead of in one burst at 9am. Sending goes through `sendDraft`,
 * exactly as a person's Send does: threading, Do Not Contact,
 * the stale-context check (a new reply from the lead retires the
 * draft before it can go) and the delivery-uncertain handling all apply.
 *
 * The immediate reply waits for a person unless its sequence says otherwise;
 * during its hold it can still be stopped with "Review before sending". A
 * draft that cannot go within 48 hours, or whose record needs a person, is
 * handed to the Action required queue like any other draft.
 */
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gte, isNotNull, lte, or, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { channelRules } from "@/lib/channels/rules.server";
import { pickInRange } from "@/lib/channels/rules";
import { isMigrationControlPaused, type MigrationControl } from "@/lib/migration/controls";
import { emailitMailboxForAddress } from "@/lib/outreach/emailit/campaign";
import { mailboxes } from "@/lib/outreach/schema";
import { isWithinWorkingHours, mailboxHoursFromWeekly } from "@/lib/outreach/workingHours";
import { isPlatformConnected } from "@/lib/platform/credentials";
import { inOrg, runInOrganization } from "@/lib/tenancy/scope";
import {
  autoFollowUpVerdict,
  followUpGapPassed,
  isAppliedClassificationStatus,
  oldestPerAccount,
  sequenceAutoSendFor,
  type AutoFollowUpCandidate,
  type AutoFollowUpHandoffReason,
} from "./autoFollowUpRules";
import { appendCrmEvent, type CrmEventActor } from "./events";
import { draftInOrg, lockCrmRecord } from "./records";
import { CrmConflictError, type CrmTransaction, withCrmTransaction } from "./repository";
import {
  crmClassifications,
  crmConversationMessages,
  crmConversations,
  crmDrafts,
  crmRecords,
  crmSendAttempts,
  crmSequenceRuns,
  crmSequenceStepRuns,
  crmSequenceSteps,
  crmSequences,
  type CrmChannel,
  type CrmClassificationStatus,
} from "./schema";
import { sendDraft, sendThroughCrmProvider, type CrmSendAdapter } from "./send";

/** Only email sends (LinkedIn and WhatsApp were retired); their old records never get a slot. */
const CHANNEL_PAUSE: Partial<Record<CrmChannel, MigrationControl>> = {
  email: "emailOutbound",
};


export type AutoFollowUpRunSummary = {
  organizations: number;
  sent: number;
  failed: number;
  handedToRep: number;
  /** Accounts with a follow-up waiting that were not free this run. */
  accountsWaiting: number;
};

/**
 * Takes a draft off the automatic path: it becomes an ordinary draft in the
 * Action required queue. No-op when it is not (or no longer) automatic.
 */
export async function handAutoFollowUpToRepInTransaction(
  tx: CrmTransaction,
  input: { draftId: string; reason: AutoFollowUpHandoffReason | "person_took_over"; actorType: CrmEventActor; actorRef?: string | null },
): Promise<boolean> {
  const [draft] = await tx.select().from(crmDrafts)
    .where(and(draftInOrg(), eq(crmDrafts.id, input.draftId))).limit(1).for("update");
  if (!draft || draft.status !== "awaiting_review" || !draft.autoSendAt) return false;
  const record = await lockCrmRecord(tx, draft.crmRecordId);
  const now = new Date();
  await tx.update(crmDrafts).set({ autoSendAt: null, updatedAt: now }).where(eq(crmDrafts.id, draft.id));
  if (record.workflowState === "waiting" || record.workflowState === "action_required") {
    await tx.update(crmRecords).set({ workflowState: "action_required", nextActionAt: now, updatedAt: now })
      .where(eq(crmRecords.id, record.id));
  }
  await appendCrmEvent(tx, {
    personId: record.personId,
    crmRecordId: record.id,
    pipelineId: record.pipelineId,
    eventType: "draft.auto_send_stopped",
    actorType: input.actorType,
    actorRef: input.actorRef,
    fromData: { draftId: draft.id, autoSendAt: draft.autoSendAt.toISOString() },
    toData: { draftId: draft.id, workflowState: "action_required" },
    meta: { reason: input.reason },
    contextVersion: record.contextVersion,
  });
  return true;
}

/**
 * The latest classification of `messageId` on the record, applied or not.
 * crm_classifications has no organization of its own: the record (already
 * locked in the caller's organization) scopes it.
 */
async function latestClassificationStatus(
  tx: CrmTransaction,
  recordId: string,
  messageId: string,
): Promise<CrmClassificationStatus | null> {
  const [row] = await tx.select({ status: crmClassifications.status }).from(crmClassifications)
    .where(and(eq(crmClassifications.crmRecordId, recordId), eq(crmClassifications.messageId, messageId)))
    .orderBy(desc(crmClassifications.createdAt)).limit(1);
  return row?.status ?? null;
}

/**
 * The opposite of a hand-off: puts a draft that is waiting in Action
 * required onto the automatic path, for when its sequence was switched on
 * after it was drafted. Only a step whose switch is on (autoSendFollowUps
 * for a follow-up, autoSendReply for the immediate reply), on a live run and
 * the record's current context. A follow-up only once the lead's latest
 * reply was answered from the CRM (follow-ups never chase an unanswered
 * reply); a reply only when it answers that latest reply and its
 * classification was applied. Returns whether it was queued.
 */
export async function queueAutoFollowUpInTransaction(
  tx: CrmTransaction,
  input: { draftId: string; at: Date; actorType: CrmEventActor; actorRef?: string | null; reason: string },
): Promise<boolean> {
  const [scope] = await tx.select({
    draft: crmDrafts,
    stepType: crmSequenceSteps.stepType,
    runStatus: crmSequenceRuns.status,
    stepStatus: crmSequenceStepRuns.status,
    autoSendFollowUps: crmSequences.autoSendFollowUps,
    autoSendReply: crmSequences.autoSendReply,
  })
    .from(crmDrafts)
    .innerJoin(crmSequenceStepRuns, eq(crmSequenceStepRuns.id, crmDrafts.sequenceStepRunId))
    .innerJoin(crmSequenceSteps, eq(crmSequenceSteps.id, crmSequenceStepRuns.sequenceStepId))
    .innerJoin(crmSequenceRuns, eq(crmSequenceRuns.id, crmSequenceStepRuns.sequenceRunId))
    .innerJoin(crmSequences, eq(crmSequences.id, crmSequenceRuns.sequenceId))
    .where(and(draftInOrg(), eq(crmDrafts.id, input.draftId)))
    .limit(1)
    .for("update", { of: crmDrafts });
  if (!scope) return false;
  const { draft } = scope;
  if (
    draft.status !== "awaiting_review" || draft.autoSendAt
    || !sequenceAutoSendFor(scope.stepType, scope)
    || scope.runStatus !== "active" || scope.stepStatus !== "awaiting_review"
  ) return false;
  const record = await lockCrmRecord(tx, draft.crmRecordId);
  if (record.contextVersion !== draft.expectedContextVersion) return false;
  if (record.workflowState !== "action_required" && record.workflowState !== "waiting") return false;
  if (!record.latestInboundMessageId) return false;
  if (scope.stepType === "reply") {
    // The reply answers the latest inbound by definition — so it must be the
    // one it was written for, read on a stage that was applied. (A newer
    // reply has bumped the context already; this is the second lock.)
    if (draft.replyForMessageId !== record.latestInboundMessageId) return false;
    if (!isAppliedClassificationStatus(await latestClassificationStatus(tx, record.id, record.latestInboundMessageId))) return false;
    return markQueued(tx, record, draft.id, input);
  }
  const [latestInbound] = await tx.select({ sentAt: crmConversationMessages.sentAt }).from(crmConversationMessages)
    .where(eq(crmConversationMessages.id, record.latestInboundMessageId)).limit(1);
  const [answered] = latestInbound
    ? await tx.select({ id: crmConversationMessages.id }).from(crmConversationMessages)
      .innerJoin(crmConversations, eq(crmConversations.id, crmConversationMessages.conversationId))
      .where(and(
        eq(crmConversations.crmRecordId, record.id),
        eq(crmConversationMessages.direction, "outbound"),
        gte(crmConversationMessages.sentAt, latestInbound.sentAt),
      )).limit(1)
    : [];
  if (!answered) return false;
  return markQueued(tx, record, draft.id, input);
}

/** Puts the draft on the automatic path and the record back to waiting for it. */
async function markQueued(
  tx: CrmTransaction,
  record: Awaited<ReturnType<typeof lockCrmRecord>>,
  draftId: string,
  input: { at: Date; actorType: CrmEventActor; actorRef?: string | null; reason: string },
): Promise<boolean> {
  const now = new Date();
  await tx.update(crmDrafts).set({ autoSendAt: input.at, updatedAt: now }).where(eq(crmDrafts.id, draftId));
  await tx.update(crmRecords).set({ workflowState: "waiting", nextActionAt: null, updatedAt: now })
    .where(eq(crmRecords.id, record.id));
  await appendCrmEvent(tx, {
    personId: record.personId,
    crmRecordId: record.id,
    pipelineId: record.pipelineId,
    eventType: "draft.auto_send_queued",
    actorType: input.actorType,
    actorRef: input.actorRef,
    fromData: { draftId: draftId, workflowState: record.workflowState },
    toData: { draftId: draftId, autoSendAt: input.at.toISOString(), workflowState: "waiting" },
    meta: { reason: input.reason },
    contextVersion: record.contextVersion,
  });
  return true;
}

/** "Review before sending": a person takes an automatic follow-up over. */
export function takeOverAutoFollowUp(input: { draftId: string; actorRef?: string | null }): Promise<boolean> {
  return withCrmTransaction((tx) => handAutoFollowUpToRepInTransaction(tx, {
    draftId: input.draftId,
    reason: "person_took_over",
    actorType: "authenticated_operator",
    actorRef: input.actorRef,
  }));
}

/**
 * Every automatic draft still waiting in a sequence, handed to a person (a
 * switch went off): only the replies or only the follow-ups with `stepType`.
 */
export async function handSequenceAutoFollowUpsToRepInTransaction(
  tx: CrmTransaction,
  input: { sequenceId: string; stepType?: "reply" | "follow_up"; actorRef?: string | null },
): Promise<number> {
  const waiting = await tx.select({ id: crmDrafts.id })
    .from(crmDrafts)
    .innerJoin(crmSequenceStepRuns, eq(crmSequenceStepRuns.id, crmDrafts.sequenceStepRunId))
    .innerJoin(crmSequenceSteps, eq(crmSequenceSteps.id, crmSequenceStepRuns.sequenceStepId))
    .innerJoin(crmSequenceRuns, eq(crmSequenceRuns.id, crmSequenceStepRuns.sequenceRunId))
    .where(and(
      draftInOrg(),
      eq(crmSequenceRuns.sequenceId, input.sequenceId),
      eq(crmDrafts.status, "awaiting_review"),
      isNotNull(crmDrafts.autoSendAt),
      ...(input.stepType ? [eq(crmSequenceSteps.stepType, input.stepType)] : []),
    ));
  let handed = 0;
  for (const draft of waiting) {
    if (await handAutoFollowUpToRepInTransaction(tx, {
      draftId: draft.id,
      reason: "sequence_auto_send_off",
      actorType: "authenticated_operator",
      actorRef: input.actorRef,
    })) handed += 1;
  }
  return handed;
}

/**
 * Due automatic drafts (follow-ups and held immediate replies) of the current
 * organization, oldest first. `autoSendAt <= now` is what keeps a reply in
 * its hold: drafts.ts sets it AUTO_REPLY_HOLD_MS ahead.
 */
async function dueCandidates(now: Date, account?: { channel: CrmChannel; accountRef: string }): Promise<AutoFollowUpCandidate[]> {
  const rows = await db
    .select({
      draftId: crmDrafts.id,
      revision: crmDrafts.revision,
      expectedContextVersion: crmDrafts.expectedContextVersion,
      autoSendAt: crmDrafts.autoSendAt,
      channel: crmConversations.channel,
      accountRef: crmConversations.accountRef,
      workflowState: crmRecords.workflowState,
      contextVersion: crmRecords.contextVersion,
      runStatus: crmSequenceRuns.status,
      stepStatus: crmSequenceStepRuns.status,
      stepType: crmSequenceSteps.stepType,
      autoSendFollowUps: crmSequences.autoSendFollowUps,
      autoSendReply: crmSequences.autoSendReply,
      replyForMessageId: crmDrafts.replyForMessageId,
      latestInboundMessageId: crmRecords.latestInboundMessageId,
      // The reading of the message the reply answers; the record (inOrg
      // below) scopes it.
      classificationStatus: sql<CrmClassificationStatus | null>`(
        SELECT ${crmClassifications.status} FROM ${crmClassifications}
        WHERE ${crmClassifications.crmRecordId} = ${crmRecords.id}
          AND ${crmClassifications.messageId} = ${crmDrafts.replyForMessageId}
        ORDER BY ${crmClassifications.createdAt} DESC
        LIMIT 1
      )`,
    })
    .from(crmDrafts)
    .innerJoin(crmRecords, eq(crmRecords.id, crmDrafts.crmRecordId))
    .innerJoin(crmConversations, eq(crmConversations.id, crmDrafts.conversationId))
    .innerJoin(crmSequenceStepRuns, eq(crmSequenceStepRuns.id, crmDrafts.sequenceStepRunId))
    .innerJoin(crmSequenceSteps, eq(crmSequenceSteps.id, crmSequenceStepRuns.sequenceStepId))
    .innerJoin(crmSequenceRuns, eq(crmSequenceRuns.id, crmSequenceStepRuns.sequenceRunId))
    .innerJoin(crmSequences, eq(crmSequences.id, crmSequenceRuns.sequenceId))
    .where(and(
      inOrg(crmRecords),
      eq(crmDrafts.status, "awaiting_review"),
      isNotNull(crmDrafts.autoSendAt),
      lte(crmDrafts.autoSendAt, now),
      ...(account ? [eq(crmConversations.channel, account.channel), eq(crmConversations.accountRef, account.accountRef)] : []),
    ))
    .orderBy(asc(crmDrafts.autoSendAt), asc(crmDrafts.createdAt))
    .limit(500);
  return rows.map((row) => ({
    draftId: row.draftId,
    revision: row.revision,
    channel: row.channel,
    accountRef: row.accountRef,
    autoSendAt: row.autoSendAt!,
    stepType: row.stepType,
    sequenceAutoSend: sequenceAutoSendFor(row.stepType, row),
    workflowState: row.workflowState,
    runActive: row.runStatus === "active",
    stepAwaitingReview: row.stepStatus === "awaiting_review",
    contextCurrent: row.contextVersion === row.expectedContextVersion,
    answersLatestInbound: row.stepType === "follow_up"
      || (row.replyForMessageId !== null && row.replyForMessageId === row.latestInboundMessageId),
    classificationApplied: row.stepType === "follow_up" || isAppliedClassificationStatus(row.classificationStatus),
  }));
}

async function lastAutoSendAt(accountRef: string): Promise<Date | null> {
  const [last] = await db.select({ createdAt: crmSendAttempts.createdAt })
    .from(crmSendAttempts)
    .innerJoin(crmDrafts, eq(crmDrafts.id, crmSendAttempts.draftId))
    .where(and(draftInOrg(), eq(crmSendAttempts.actorType, "system"), eq(crmSendAttempts.accountRef, accountRef)))
    .orderBy(desc(crmSendAttempts.createdAt))
    .limit(1);
  return last?.createdAt ?? null;
}

async function gapPassed(channel: CrmChannel, accountRef: string, now: Date): Promise<boolean> {
  if (channel !== "email") return false;
  const { crmFollowUpGapMinutes } = await channelRules("email");
  return followUpGapPassed(await lastAutoSendAt(accountRef), crmFollowUpGapMinutes, now);
}

/**
 * Whether the email scheduler should leave this mailbox's turn to a waiting
 * automatic follow-up: one is due and the mailbox's follow-up gap has passed.
 */
export async function mailboxHasAutoFollowUpWaiting(emailAddress: string, now: Date): Promise<boolean> {
  if (isMigrationControlPaused("crmAutoSend")) return false;
  const candidates = await dueCandidates(now, { channel: "email", accountRef: emailAddress });
  if (!candidates.some((candidate) => autoFollowUpVerdict(candidate, now).verdict === "send")) return false;
  return gapPassed("email", emailAddress, now);
}

type AccountSlot = { ok: false } | { ok: true; afterSend?: () => Promise<void> };

/** Whether the account may send one follow-up now; for a mailbox it also takes the mailbox's turn. */
async function takeAccountSlot(channel: CrmChannel, accountRef: string, now: Date): Promise<AccountSlot> {
  // Only email sends now (LinkedIn and WhatsApp were retired; docs/cleanup-plan.md).
  const pause = CHANNEL_PAUSE[channel];
  if (!pause || isMigrationControlPaused(pause)) return { ok: false };
  // Google only for a Gmail mailbox: an Emailit sender sends without it (send.ts).
  if (!(await emailitMailboxForAddress(accountRef)) && !(await isPlatformConnected("google"))) return { ok: false };
  if (!(await gapPassed(channel, accountRef, now))) return { ok: false };

  if (channel === "email") {
    const [mailbox] = await db.select().from(mailboxes)
      .where(and(inOrg(mailboxes), eq(mailboxes.emailAddress, accountRef))).limit(1);
    if (!mailbox) {
      // A thread on an address that is not a sending mailbox here: only the
      // organization's default hours and the follow-up gap apply.
      const { sendingHours } = await channelRules("email");
      return isWithinWorkingHours(mailboxHoursFromWeekly(sendingHours), now) ? { ok: true } : { ok: false };
    }
    if (mailbox.status !== "connected") return { ok: false };
    if (!isWithinWorkingHours(mailbox.workingHours, now)) return { ok: false };
    if (mailbox.todayEmailsSent >= mailbox.dailySendLimit) return { ok: false };
    // Take the mailbox's turn before sending, so the campaign scheduler cannot
    // send in the same moment; the gap is the one campaigns use.
    const { sendGapMinutes } = await channelRules("email");
    const [taken] = await db.update(mailboxes)
      .set({ nextEmailTime: new Date(now.getTime() + pickInRange(sendGapMinutes) * 60_000) })
      .where(and(
        inOrg(mailboxes),
        eq(mailboxes.id, mailbox.id),
        or(isNull(mailboxes.nextEmailTime), lte(mailboxes.nextEmailTime, now)),
      ))
      .returning({ id: mailboxes.id });
    if (!taken) return { ok: false };
    return {
      ok: true,
      afterSend: async () => {
        await db.update(mailboxes)
          .set({ todayEmailsSent: sql`${mailboxes.todayEmailsSent} + 1` })
          .where(and(inOrg(mailboxes), eq(mailboxes.id, mailbox.id)));
      },
    };
  }

  return { ok: false };
}

const sendAutomatically: CrmSendAdapter = sendThroughCrmProvider;

async function runOrganization(summary: AutoFollowUpRunSummary, now: Date, send: CrmSendAdapter): Promise<void> {
  const sendable: AutoFollowUpCandidate[] = [];
  for (const candidate of await dueCandidates(now)) {
    const decision = autoFollowUpVerdict(candidate, now);
    if (decision.verdict === "send") sendable.push(candidate);
    if (decision.verdict !== "hand_to_rep") continue;
    const handed = await withCrmTransaction((tx) => handAutoFollowUpToRepInTransaction(tx, {
      draftId: candidate.draftId,
      reason: decision.reason,
      actorType: "system",
    }));
    if (handed) summary.handedToRep += 1;
  }

  for (const candidate of oldestPerAccount(sendable)) {
    const slot = await takeAccountSlot(candidate.channel, candidate.accountRef, now);
    if (!slot.ok) {
      summary.accountsWaiting += 1;
      continue;
    }
    try {
      await sendDraft({
        draftId: candidate.draftId,
        revision: candidate.revision,
        // One key per draft revision: a retry of the same text replays, never resends.
        idempotencyKey: `crm-auto-follow-up:${candidate.draftId}:${candidate.revision}`,
        requestId: randomUUID(),
        actorType: "system",
      }, { send });
      await slot.afterSend?.();
      summary.sent += 1;
    } catch (error) {
      summary.failed += 1;
      console.error(`[crm/autoFollowUps] Draft ${candidate.draftId} was not sent:`, error instanceof Error ? error.message : error);
      // A definite failure has already put the record in Problems, and an
      // uncertain one asks a person to reconcile. A refusal before sending
      // (Do Not Contact, the draft just went stale) changed nothing, so the
      // draft would be retried every run: give it to a person instead.
      if (error instanceof CrmConflictError) {
        await withCrmTransaction((tx) => handAutoFollowUpToRepInTransaction(tx, {
          draftId: candidate.draftId,
          reason: "send_refused",
          actorType: "system",
        })).catch(() => undefined);
      }
    }
  }
}

/** One pass over every organization with an automatic follow-up due. */
export async function runCrmAutoFollowUps(options: { now?: Date; send?: CrmSendAdapter } = {}): Promise<AutoFollowUpRunSummary> {
  const summary: AutoFollowUpRunSummary = { organizations: 0, sent: 0, failed: 0, handedToRep: 0, accountsWaiting: 0 };
  if (isMigrationControlPaused("crmAutoSend")) return summary;
  const now = options.now ?? new Date();
  // Platform-wide on purpose: this is how the job finds which organizations to visit.
  const organizations = await db
    .selectDistinct({ organizationId: crmRecords.organizationId })
    .from(crmDrafts)
    .innerJoin(crmRecords, eq(crmRecords.id, crmDrafts.crmRecordId))
    .where(and(
      eq(crmDrafts.status, "awaiting_review"),
      isNotNull(crmDrafts.autoSendAt),
      lte(crmDrafts.autoSendAt, now),
    ));
  for (const { organizationId } of organizations) {
    summary.organizations += 1;
    try {
      await runInOrganization(organizationId, () => runOrganization(summary, now, options.send ?? sendAutomatically));
    } catch (error) {
      console.error(`[crm/autoFollowUps] Organization ${organizationId} failed:`, error instanceof Error ? error.message : error);
    }
  }
  return summary;
}

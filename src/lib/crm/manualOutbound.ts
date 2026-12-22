import { and, eq, gt, gte, inArray } from "drizzle-orm";
import type { CrmConversation, CrmConversationMessage } from "./conversations";
import { appendCrmEvent, type CrmEventActor } from "./events";
import type { CrmExecutor, CrmTransaction } from "./repository";
import { draftInOrg, type CrmRecord } from "./records";
import { crmClassifications, crmConversationMessages, crmConversations, crmDrafts, crmRecords, type CrmClassificationStatus } from "./schema";

import { inOrg } from "@/lib/tenancy/scope";

/**
 * A message the rep sent to the lead outside a CRM draft — typed on their
 * phone, or sent from a messaging surface (WhatsApp Messages, Calling) that
 * does not go through sendDraft — recorded on the CRM conversation as
 * outbound, so the record knows the lead was answered.
 *
 * When it answers the latest inbound reply, it has the effect a hand-written
 * draft sent through sendDraft has (send.ts, the non-sequence branch): the
 * record goes idle, the active sequence is interrupted, open drafts go
 * stale, and the reply's classification is acknowledged. What the rep sent
 * is the reply; the AI's pending one is not needed any more.
 */

export type ManualOutboundDecision =
  /** It answers the latest inbound: the record leaves Action required. */
  | "answered"
  /**
   * It answers the latest inbound, but that reply is still being classified.
   * Only the message is recorded; the classification job sees the reply was
   * answered (latestInboundAnswered) and settles the record instead of drafting.
   */
  | "await_classification"
  /** Recorded as history only; the workflow is left alone. */
  | "record_only";

export type ManualOutboundRecordState = Pick<
  CrmRecord,
  "workflowState" | "latestInboundMessageId" | "lastInboundAt" | "lastOutboundAt"
>;

/** Whether an outbound message has gone out since the record's latest inbound reply. */
export function latestInboundAnswered(
  record: Pick<CrmRecord, "latestInboundMessageId" | "lastInboundAt" | "lastOutboundAt">,
): boolean {
  if (!record.latestInboundMessageId || !record.lastInboundAt || !record.lastOutboundAt) return false;
  return record.lastOutboundAt.getTime() >= record.lastInboundAt.getTime();
}

/**
 * What a manual outbound message sent at `sentAt` does to the record, read
 * before the message updates last_outbound_at. Pure, for the tests.
 */
export function manualOutboundDecision(record: ManualOutboundRecordState, sentAt: Date): ManualOutboundDecision {
  // A call-only record (no inbound reply) is WhatsApp Calling's: its
  // follow-up date is mirrored from there (calls/crmFollowUp.ts) and must
  // not be cleared by a message.
  if (!record.latestInboundMessageId) return "record_only";
  // Older than the latest reply (e.g. a late webhook echo): it cannot be the
  // answer to it.
  if (record.lastInboundAt && sentAt.getTime() < record.lastInboundAt.getTime()) return "record_only";
  // The reply was already answered; this is conversation, not a transition.
  if (latestInboundAnswered(record)) return "record_only";
  switch (record.workflowState) {
    case "action_required":
    case "waiting":
      return "answered";
    case "unclassified":
    case "classifying":
      return "await_classification";
    // idle: nothing pending. paused / closed: a person set that on purpose.
    // error: needs a person to look at what failed (and error → idle is not
    // a transition the state machine allows).
    case "idle":
    case "paused":
    case "closed":
    case "error":
      return "record_only";
  }
}

/**
 * Whether the rep answered this inbound message before the AI got to it: an
 * outbound message on the same record, sent after the reply and recorded
 * after the reply reached the CRM. The second condition keeps a late-synced
 * email reply from counting as answered by a send that went out before the
 * CRM knew about it.
 */
export async function inboundAnsweredSince(
  executor: CrmExecutor,
  recordId: string,
  inboundMessageId: string,
): Promise<boolean> {
  const [inbound] = await executor
    .select({ sentAt: crmConversationMessages.sentAt, createdAt: crmConversationMessages.createdAt })
    .from(crmConversationMessages)
    .innerJoin(crmConversations, eq(crmConversations.id, crmConversationMessages.conversationId))
    .where(and(inOrg(crmConversations), eq(crmConversationMessages.id, inboundMessageId)))
    .limit(1);
  if (!inbound) return false;
  const [answer] = await executor
    .select({ id: crmConversationMessages.id })
    .from(crmConversationMessages)
    .innerJoin(crmConversations, eq(crmConversations.id, crmConversationMessages.conversationId))
    .where(and(
      inOrg(crmConversations),
      eq(crmConversations.crmRecordId, recordId),
      eq(crmConversationMessages.direction, "outbound"),
      // Typed comparisons, not raw sql: a Date interpolated into sql`` is sent
      // as its toString() ("Wed Sep 30 2026 … (Coordinated Universal Time)"),
      // which Postgres cannot read — the classification job failed on it.
      gte(crmConversationMessages.sentAt, inbound.sentAt),
      gt(crmConversationMessages.createdAt, inbound.createdAt),
    ))
    .limit(1);
  return Boolean(answer);
}

/**
 * Where a reply sent from AgentSDR outside any sequence step leaves the
 * record. Usually idle — but while the latest reply's category is still a
 * proposal, the record stays in Action required so a person confirms it:
 * confirming is what starts that stage's follow-ups. Pure, for the tests.
 */
export function workflowStateAfterOffScriptSend(
  latestClassificationStatus: CrmClassificationStatus | null,
): "idle" | "action_required" {
  return latestClassificationStatus === "proposed" ? "action_required" : "idle";
}

/**
 * Whether the rep answered this inbound message from AgentSDR: a CRM draft
 * written for it — AI or hand-written — went out through sendDraft. Only
 * that kind of answer starts the stage's follow-ups; one typed outside the
 * platform (phone, WhatsApp Web, Gmail) leaves them off.
 */
export async function inboundAnsweredFromCrm(
  executor: CrmExecutor,
  recordId: string,
  inboundMessageId: string,
): Promise<boolean> {
  const [sent] = await executor
    .select({ id: crmDrafts.id })
    .from(crmDrafts)
    .where(and(
      draftInOrg(),
      eq(crmDrafts.crmRecordId, recordId),
      eq(crmDrafts.replyForMessageId, inboundMessageId),
      eq(crmDrafts.status, "sent"),
    ))
    .limit(1);
  return Boolean(sent);
}

/**
 * Takes a record whose latest reply the rep already answered out of the
 * queue: the classification job's ending when a manual outbound message
 * arrived while it ran (the "await_classification" decision).
 */
export async function settleAnsweredRecordInTransaction(
  tx: CrmTransaction,
  record: CrmRecord,
  input: { reason: string; actorType: CrmEventActor; actorRef?: string | null },
): Promise<void> {
  if (record.workflowState === "idle") return;
  const now = new Date();
  await tx.update(crmRecords).set({ workflowState: "idle", nextActionAt: null, updatedAt: now })
    .where(eq(crmRecords.id, record.id));
  if (record.latestInboundMessageId) {
    await tx.update(crmClassifications).set({ acknowledgedAt: now, updatedAt: now }).where(and(
      eq(crmClassifications.crmRecordId, record.id),
      eq(crmClassifications.messageId, record.latestInboundMessageId),
      inArray(crmClassifications.status, ["auto_applied", "accepted", "overridden"]),
    ));
  }
  await appendCrmEvent(tx, {
    personId: record.personId,
    crmRecordId: record.id,
    pipelineId: record.pipelineId,
    eventType: "workflow.state_changed",
    actorType: input.actorType,
    actorRef: input.actorRef,
    fromData: { workflowState: record.workflowState, nextActionAt: record.nextActionAt },
    toData: { workflowState: "idle", nextActionAt: null },
    meta: { reason: input.reason },
    contextVersion: record.contextVersion,
  });
}

export type RecordManualOutboundResult = {
  conversation: CrmConversation;
  message: CrmConversationMessage;
  duplicate: boolean;
  decision: ManualOutboundDecision | null;
};

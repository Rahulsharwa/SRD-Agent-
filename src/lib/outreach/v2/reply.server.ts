import "server-only";
/**
 * Agent 04 in the CRM: which conversations it answers (email replies on a V2
 * enrollment's own thread, nothing else), the record it is shown (built from
 * trusted rows: the enrollment's V2 record, the CRM thread, the open meeting
 * proposal and its provider-verified state), and the calendar operations its
 * decisions may run through the meeting gateway. The CRM draft path
 * (crm/drafts.ts) calls these; every other conversation keeps the CRM writer.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { organizations } from "@/lib/auth/schema";
import { crmConversationMessages, crmMeetings } from "@/lib/crm/schema";
import { isRfcMessageId } from "@/lib/crm/send";
import { cancelMeeting, confirmMeeting, getProposal, proposeMeeting } from "@/lib/scheduling/gateway";
import { enrollmentScheduling } from "@/lib/scheduling/campaign";
import { meetingProposals } from "@/lib/scheduling/schema";
import { schedulingSettings } from "@/lib/scheduling/settings";
import { slotId, v2MeetingState, verifyBooking, type MeetingView, type ProposalView } from "@/lib/scheduling/v2Verify";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { personalizationContext, v2ReplyBaseRecord } from "../intelligence/personalization";
import { leadsInOrg } from "../orgScope";
import { outreachCampaigns, outreachEmails, outreachLeads } from "../schema";
import { hasUnsettledSend, runV2Agent } from "./engine.server";
import { isV2Campaign } from "./version";
import type { V2HistoryItem, V2Record } from "./types";

export type V2ReplyScope = { campaignId: string; leadId: string; personId: string; enrollmentStatus: string; currentStep: number };

/**
 * The V2 enrollment a CRM email thread belongs to: the person's enrollment
 * whose sent emails carry this thread (or the Emailit route's enrollment id).
 * Exactly one, of a V2 campaign; otherwise null and the CRM writer answers.
 */
export async function v2ReplyScope(personId: string, threadId: string | null): Promise<V2ReplyScope | null> {
  if (!threadId) return null;
  const emailit = threadId.match(/^emailit:([0-9a-f-]{36})$/i)?.[1] ?? null;
  const rows = await db.select({ lead: outreachLeads, campaign: outreachCampaigns }).from(outreachLeads)
    .innerJoin(outreachCampaigns, and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, outreachLeads.campaignId)))
    .where(and(leadsInOrg(), eq(outreachLeads.personId, personId), emailit ? eq(outreachLeads.id, emailit)
      : sql`exists (select 1 from ${outreachEmails} e where e.lead_id = ${outreachLeads.id} and e.thread_id = ${threadId} and e.step_number >= 1)`))
    .limit(2);
  const v2 = rows.filter((row) => isV2Campaign(row.campaign));
  if (v2.length !== 1 || rows.length !== 1) return null;
  const { lead, campaign } = v2[0];
  return { campaignId: campaign.id, leadId: lead.id, personId, enrollmentStatus: lead.sequenceStatus, currentStep: lead.currentStep };
}

const rfcId = (message: { raw: unknown; providerMessageId: string | null }) => {
  const raw = message.raw && typeof message.raw === "object" ? (message.raw as { messageId?: unknown }) : null;
  if (isRfcMessageId(raw?.messageId)) return raw.messageId.trim();
  return isRfcMessageId(message.providerMessageId) ? message.providerMessageId.trim() : null;
};

async function meetingFor(proposal: { providerUid: string | null; recordId: string } | null): Promise<MeetingView | null> {
  if (!proposal?.providerUid) return null;
  const [row] = await db.select().from(crmMeetings).where(and(inOrg(crmMeetings), eq(crmMeetings.crmRecordId, proposal.recordId),
    eq(crmMeetings.providerBookingUid, proposal.providerUid))).limit(1);
  return row ? { providerBookingUid: row.providerBookingUid, status: row.status, startAt: row.startAt, endAt: row.endAt, meetingTimezone: row.meetingTimezone } : null;
}

export type V2ReplyContext = {
  record: V2Record; organizationName: string; proposal: ProposalView | null; automaticBooking: boolean; conversationAddresses: string[];
};

/**
 * Agent 04's record: the enrollment's V2 record with no stage, the CRM
 * thread as history, the inbound being answered, and the calendar as the
 * gateway and the provider know it. An invitation whose times have all
 * passed is closed here, so the agent sees no meeting and may ask again.
 */
export async function buildV2ReplyRecord(input: {
  scope: V2ReplyScope; recordId: string; conversationId: string; threadId: string | null; inboundMessageId: string; feedback?: string | null;
}): Promise<V2ReplyContext> {
  const now = new Date();
  const [organization] = await db.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, currentOrganizationId()));
  const organizationName = organization?.name ?? "";
  const step = Math.min(5, Math.max(1, input.scope.currentStep));
  const context = await personalizationContext(input.scope.campaignId, input.scope.leadId, step);
  const base = v2ReplyBaseRecord(context, organizationName);

  const messages = await db.select().from(crmConversationMessages)
    .where(eq(crmConversationMessages.conversationId, input.conversationId))
    .orderBy(asc(crmConversationMessages.sentAt), asc(crmConversationMessages.id));
  const inbound = messages.find((message) => message.id === input.inboundMessageId);
  if (!inbound || inbound.direction !== "inbound") throw new Error("The inbound message being answered is not on this conversation.");
  const known = new Set(base.history.map((item) => item.message_id).filter(Boolean));
  const threadHistory: V2HistoryItem[] = messages.filter((message) => message.id !== inbound.id && message.sentAt <= inbound.sentAt)
    .filter((message) => { const id = rfcId(message); return !id || !known.has(id); })
    .map((message) => ({ stage: null, direction: message.direction, status: message.direction === "inbound" ? "received" : "accepted",
      provider_id: message.providerMessageId, message_id: rfcId(message), thread_id: input.threadId,
      sent_at: message.sentAt.toISOString(), subject: message.subject, body_text: message.bodyText }));
  const raw = inbound.raw && typeof inbound.raw === "object" ? inbound.raw as { from?: unknown } : null;
  const conversationAddresses = [...new Set(messages.flatMap((message) => {
    const value = message.raw && typeof message.raw === "object" ? message.raw as Record<string, unknown> : {};
    return ["from", "to", "cc"].flatMap((key) => String(value[key] ?? "").match(/[^\s<>,;"']+@[^\s<>,;"']+/g) ?? []);
  }).map((address) => address.toLowerCase()))];

  // The open proposal, closed first if every offered time has passed (an expired invitation).
  let row: typeof meetingProposals.$inferSelect | null = await getProposal(input.recordId);
  let closedExpired = false;
  if (row?.status === "proposed" && !row.slots.some((slot) => Date.parse(slot.start) > now.getTime())) {
    closedExpired = true;
    await db.update(meetingProposals).set({ status: "closed", lastError: "Expired: every offered time passed.", updatedAt: now })
      .where(and(inOrg(meetingProposals), eq(meetingProposals.id, row.id), eq(meetingProposals.status, "proposed")));
    row = null;
  }
  const proposal: ProposalView | null = row ? { id: row.id, status: row.status, email: row.email, timezone: row.timezone, slots: row.slots,
    selected: row.selected ?? null, providerUid: row.providerUid, updatedAt: row.updatedAt } : null;
  const meeting = await meetingFor(row ? { providerUid: row.providerUid, recordId: row.recordId } : null);
  const state = v2MeetingState(proposal, meeting, now);
  const verified = proposal && proposal.status === "booked"
    ? verifyBooking({ requestId: proposal.id, start: proposal.selected?.start ?? meeting?.startAt.toISOString() ?? null,
      end: proposal.selected?.end ?? meeting?.endAt.toISOString() ?? null, timezone: proposal.timezone, attendeeEmail: proposal.email },
    proposal, meeting, { email: base.person.email })
    : null;
  const settings = await schedulingSettings();
  const scheduling = await enrollmentScheduling(input.scope.leadId, settings);
  const automaticBooking = Boolean(scheduling.provider && scheduling.config.bookingMode === "automatic");

  const record: V2Record = {
    ...base,
    history: [...base.history, ...threadHistory].sort((a, b) => (a.sent_at ?? "").localeCompare(b.sent_at ?? "")),
    state: {
      ...base.state, sequence: null, first_eligible: false, followup_eligible: false, unprocessed_inbound: true,
      pending_send: await hasUnsettledSend(input.scope.leadId), meeting_status: state.status,
      ...(state.expired || closedExpired ? { meeting_expired: true } : {}),
      ...(input.feedback ? { reviewer_feedback: input.feedback } : {}),
    },
    inbound: {
      event_id: inbound.id, provider_id: inbound.providerMessageId, message_id: rfcId(inbound), thread_id: input.threadId,
      sender_email: typeof raw?.from === "string" ? raw.from.match(/[^\s<>]+@[^\s<>]+/)?.[0] ?? null : base.person.email,
      received_at: inbound.sentAt.toISOString(), latest_text: inbound.bodyText, processing_status: "processing", quoted_text: null, callback: false,
    },
    calendar: proposal ? {
      request_id: proposal.id, owner_id: row?.target ?? null, attendee_email: proposal.email, timezone: proposal.timezone,
      duration_minutes: proposal.slots[0] ? Math.round((Date.parse(proposal.slots[0].end) - Date.parse(proposal.slots[0].start)) / 60_000) : null,
      checked_at: now.toISOString(), expires_at: state.slots[0]?.start ?? null,
      slots: state.slots.map((slot) => ({ slot_id: slotId(proposal.id, slot), start: slot.start, end: slot.end, free: true })),
      existing_event_id: proposal.providerUid,
      event_id: verified?.status === "confirmed" ? proposal.providerUid : null,
      callback_status: verified?.status ?? (proposal.status === "booked" ? "pending" : proposal.status),
      callback: verified ? { status: verified.status, reasons: verified.reasons } : null,
    } : null,
  };
  return { record, organizationName, proposal, automaticBooking, conversationAddresses };
}

export function runV2ReplyAgent(context: V2ReplyContext, personId: string) {
  return runV2Agent("v2Reply", context.record, context.organizationName, personId, AbortSignal.timeout(180_000));
}

/** The calendar operation a decision asks for, through the gateway. Throws SchedulingError when the gateway refuses. */
export async function runV2CalendarOperation(plan: { kind: "availability" } | { kind: "book"; proposalId: string; start: string } | { kind: "cancel"; proposalId: string },
  input: { recordId: string; leadId: string; timezone: string }): Promise<string | null> {
  if (plan.kind === "availability") {
    const start = new Date(Date.now() + 86_400_000);
    const end = new Date(start.getTime() + 5 * 86_400_000);
    const result = await proposeMeeting({ recordId: input.recordId, enrollmentId: input.leadId, start: start.toISOString(), end: end.toISOString(), timezone: input.timezone });
    return result.proposal ? null : "No free times in the next week.";
  }
  if (plan.kind === "book") {
    // prospect = true: only where the organization books automatically.
    const result = await confirmMeeting(plan.proposalId, plan.start, "AI reply agent", true);
    return result.status === "booked" ? null : "The provider did not book the slot.";
  }
  const result = await cancelMeeting(plan.proposalId);
  return result && "cancelUrl" in result ? "Calendly cancels through the invitee's own link; a person must send it." : null;
}

/** Proposals still waiting on the provider for a record (a booking in flight is never repeated). */
export async function pendingBooking(recordId: string) {
  const [row] = await db.select({ id: meetingProposals.id }).from(meetingProposals).where(and(inOrg(meetingProposals),
    eq(meetingProposals.recordId, recordId), inArray(meetingProposals.status, ["submitting", "uncertain"]))).limit(1);
  return Boolean(row);
}

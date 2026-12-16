/**
 * Moving a campaign lead on once one of its steps is out — shared by the send
 * tick (scheduler.ts) and the reconciler that settles sends found in Sent
 * after the fact (sendReconcile.ts), so the two cannot drift.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { outreachCampaigns, outreachEmails, outreachLeads, type OutreachLeadStatus, type SequenceStep } from "./schema";
import { leadsInOrg } from "./orgScope";
import { inOrg } from "@/lib/tenancy/scope";
import { v2Context } from "./v2/version";
import { stageTiming } from "./v2/timing";
import { channelRules } from "@/lib/channels/rules.server";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Statuses in which the sequence is still running and the sender may move it on. */
export const SENDING_LEAD_STATUSES: OutreachLeadStatus[] = ["pending", "initial_sent", "in_follow_up"];

/**
 * Step `lead.currentStep` went out at `sentAt` from `mailboxId`. Advances the
 * lead only while it is still on that step (so a second settle is a no-op),
 * and changes its status and next send only while it is still sending: a reply,
 * bounce or stop that landed during the send keeps the lead stopped.
 */
export async function advanceLeadAfterSend(
  lead: { id: string; currentStep: number },
  sequence: SequenceStep[],
  mailboxId: string,
  sentAt: Date,
) {
  const nextStep = sequence[lead.currentStep + 1];
  const waitDays = Number(nextStep?.waitDays);
  const planned = nextStep ? await v2NextSendAt(lead, sentAt)
    ?? new Date(sentAt.getTime() + (Number.isFinite(waitDays) ? Math.max(0, waitDays) : 0) * DAY_MS) : null;
  // The organization's minimum gap is a floor under every campaign's own wait (a 0-day wait included).
  const nextSendAt = planned ? laterOf(planned, earliestFollowUpAt(sentAt, (await channelRules("email")).followUpMinGapHours)) : null;
  const status: OutreachLeadStatus = nextStep ? (lead.currentStep === 0 ? "initial_sent" : "in_follow_up") : "sequence_completed";
  const sending = sql`${outreachLeads.sequenceStatus} in ('pending', 'initial_sent', 'in_follow_up')`;

  await db
    .update(outreachLeads)
    .set({
      mailboxId,
      currentStep: lead.currentStep + 1,
      sequenceStatus: sql`case when ${sending} then ${status} else ${outreachLeads.sequenceStatus} end`,
      nextSendAt: sql`case when ${sending} then ${nextSendAt?.toISOString() ?? null}::timestamptz else ${outreachLeads.nextSendAt} end`,
      updatedAt: new Date(),
    })
    .where(and(leadsInOrg(), eq(outreachLeads.id, lead.id), eq(outreachLeads.currentStep, lead.currentStep)));
}

/** The earliest a follow-up may go out after an email sent at `sentAt`. */
export function earliestFollowUpAt(sentAt: Date, minGapHours: number): Date {
  return new Date(sentAt.getTime() + Math.max(0, minGapHours) * 3_600_000);
}

const laterOf = (a: Date, b: Date) => (a > b ? a : b);

/**
 * A V2 enrollment's next stage time from its campaign's schedule (timing.ts),
 * or null for any other campaign. A stage that cannot be timed (a missing
 * date, a closed window) is due now, so the send worker records its hold.
 */
async function v2NextSendAt(lead: { id: string; currentStep: number }, sentAt: Date): Promise<Date | null> {
  const [row] = await db.select({ intelligence: outreachCampaigns.intelligence }).from(outreachLeads)
    .innerJoin(outreachCampaigns, and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, outreachLeads.campaignId)))
    .where(and(leadsInOrg(), eq(outreachLeads.id, lead.id))).limit(1);
  const context = v2Context(row);
  if (!context) return null;
  const [first] = lead.currentStep === 0 ? [{ at: sentAt }] : await db.select({ at: sql<Date>`min(${outreachEmails.sentAt})` }).from(outreachEmails)
    .where(and(eq(outreachEmails.leadId, lead.id), eq(outreachEmails.status, "sent"), sql`${outreachEmails.stepNumber} >= 1`));
  const firstSentAt = first?.at ? new Date(first.at) : sentAt;
  const timing = stageTiming({ context, stage: lead.currentStep + 1, now: sentAt, firstSentAt, lastSentAt: sentAt });
  return timing.status === "due" || timing.status === "wait" ? timing.dueAt : sentAt;
}

/** The lead's step could not be sent and will not be tried again. */
export async function failLead(leadId: string, currentStep: number) {
  await db
    .update(outreachLeads)
    .set({ sequenceStatus: "failed", nextSendAt: null, updatedAt: new Date() })
    .where(and(
      leadsInOrg(),
      eq(outreachLeads.id, leadId),
      eq(outreachLeads.currentStep, currentStep),
      inArray(outreachLeads.sequenceStatus, SENDING_LEAD_STATUSES),
    ));
}

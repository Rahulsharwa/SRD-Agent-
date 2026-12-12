/**
 * A person settles a send whose delivery could not be confirmed (plan §6,
 * `manual_review`). "sent": they found it in the mailbox or the provider's log,
 * so it counts and the lead moves on. "not_sent": they are sure it never left,
 * so the claim fails and the scheduler may send it once more. Nothing here
 * contacts a provider.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { recordAudit } from "@/lib/audit/events";
import { inOrg } from "@/lib/tenancy/scope";
import { outreachCampaigns, outreachEmails, outreachLeads } from "./schema";
import { advanceLeadAfterSend } from "./leadProgress";
import { markDraftSent } from "./intelligence/personalization";
import { MAX_SEND_ATTEMPTS } from "./sendErrors";

export type SendReviewOutcome = "sent" | "not_sent";

export class SendReviewError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** Sends waiting for a person, newest first. */
export async function sendsNeedingReview(campaignId?: string, limit = 100) {
  return db.select({
    id: outreachEmails.id, leadId: outreachEmails.leadId, campaignId: outreachLeads.campaignId, campaignName: outreachCampaigns.name,
    stepNumber: outreachEmails.stepNumber, recipient: outreachEmails.recipient, subject: outreachEmails.subject,
    status: outreachEmails.status, error: outreachEmails.error, createdAt: outreachEmails.createdAt,
  }).from(outreachEmails)
    .innerJoin(outreachLeads, eq(outreachLeads.id, outreachEmails.leadId))
    .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
    .where(and(inOrg(outreachCampaigns), eq(outreachEmails.status, "manual_review"),
      campaignId ? eq(outreachCampaigns.id, campaignId) : undefined))
    .orderBy(desc(outreachEmails.createdAt)).limit(Math.min(Math.max(limit, 1), 500));
}

export async function resolveSendReview(emailId: string, outcome: SendReviewOutcome, actor: string) {
  const [row] = await db.select({ email: outreachEmails, lead: outreachLeads, campaign: outreachCampaigns })
    .from(outreachEmails)
    .innerJoin(outreachLeads, eq(outreachLeads.id, outreachEmails.leadId))
    .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
    .where(and(inOrg(outreachCampaigns), eq(outreachEmails.id, emailId)));
  if (!row) throw new SendReviewError("Send not found", 404);
  const { email, lead, campaign } = row;
  if (email.status !== "manual_review") throw new SendReviewError("This send is not waiting for a decision", 409);

  const now = new Date();
  const fence = and(eq(outreachEmails.id, email.id), eq(outreachEmails.leaseVersion, email.leaseVersion), inArray(outreachEmails.status, ["manual_review"]));
  const [saved] = await db.transaction(async (tx) => {
    const updated = outcome === "sent"
      ? await tx.update(outreachEmails).set({ status: "sent", sentAt: email.sentAt ?? email.createdAt ?? now, error: null })
        .where(fence).returning()
      : await tx.update(outreachEmails).set({
        status: "failed", error: "A person confirmed it was not sent",
        attempts: sql`least(${outreachEmails.attempts}, ${MAX_SEND_ATTEMPTS - 1})`,
        leaseVersion: sql`${outreachEmails.leaseVersion} + 1`,
      }).where(fence).returning();
    if (updated.length) {
      await recordAudit(tx, {
        actor, action: "outreach.send_reviewed", targetType: "outreach_email", targetId: email.id,
        details: { outcome, campaignId: campaign.id, leadId: lead.id, stepNumber: email.stepNumber },
      });
    }
    return updated;
  });
  if (!saved) throw new SendReviewError("This send changed while you were deciding; reload and try again", 409);

  if (outcome === "sent") {
    if (email.draftId) await markDraftSent(email.draftId, email.id);
    const onThisStep = campaign.sequence[lead.currentStep]?.stepNumber === email.stepNumber;
    if (onThisStep && email.mailboxId) await advanceLeadAfterSend(lead, campaign.sequence, email.mailboxId, saved.sentAt ?? now);
  }
  return { id: saved.id, status: saved.status };
}

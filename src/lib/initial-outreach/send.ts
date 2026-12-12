import "server-only";

import { and, desc, eq, or, sql } from "drizzle-orm";
import { withApiUsage } from "@/lib/api-usage/track";
import { db } from "@/lib/db";
import { publicAppUrl } from "@/lib/http/publicAppUrl";
import { leadEligibility } from "@/lib/imported-leads/activity";
import { withCrmWrite } from "@/lib/imported-leads/baserow";
import { ImportedLeadError } from "@/lib/imported-leads/errors";
import { encryptIntegrationCredential } from "@/lib/integrations/credentials";
import { unsubscribePostUrl, unsubscribeUrl } from "@/lib/outreach/render";
import { lockInitialCampaignRecipient } from "@/lib/outreach/initialCampaignClaim";
import { mailboxes, outreachEmails, outreachLeads } from "@/lib/outreach/schema";
import { suppressInTransaction } from "@/lib/suppression/service";
import { isSameLocalDay, isWithinWorkingHours } from "@/lib/outreach/workingHours";
import { inOrg } from "@/lib/tenancy/scope";
import { outreachHistoryField, renderEmailHtml, validateEmailHtml } from "./content";
import { assertApprovedResearch, emailScope, initialDraft, researchDigest, type ComposerContext, type InitialDraft } from "./drafts";
import { dispatchEmail, gmailReplies, InitialSendFailure, lookupEmailit, lookupGmail, resolveSender } from "./providers";
import { initialEmails as emails, type InitialStatus } from "./schema";
import { getInitialCampaign, initialSendingMode } from "./settings";

async function checkCampaign(draft: InitialDraft, automatic: boolean) {
  if (automatic && (!draft.campaignId || await initialSendingMode(draft.campaignId) !== "automatic")) {
    throw new ImportedLeadError("Automatic sending requires an active campaign with automatic mode.", 409);
  }
  if (!draft.campaignId) return;
  const campaign = await getInitialCampaign(draft.campaignId);
  if (campaign.status !== "active") throw new ImportedLeadError("Activate the selected campaign before sending.", 409);
  const choice = draft.choice;
  if (campaign.emailitMailboxId && (choice.provider !== "emailit" || choice.mailboxId !== campaign.emailitMailboxId)) {
    throw new ImportedLeadError("Choose the Emailit sender configured for this campaign.", 409);
  }
  if (!campaign.emailitMailboxId && campaign.mailboxIds !== null && (choice.provider !== "gmail" || !campaign.mailboxIds.includes(choice.mailboxId))) {
    throw new ImportedLeadError("The selected sender is outside this campaign’s allowed mailboxes.", 409);
  }
}

async function historyFieldAvailable(context: ComposerContext) {
  const fields = await context.connection.fields();
  return fields.some((field) => field.name === outreachHistoryField && ["text", "long_text"].includes(field.type));
}

async function assertCanSend(context: ComposerContext, draft: InitialDraft, automatic: boolean) {
  await checkCampaign(draft, automatic);
  const fresh = await context.connection.row(context.lead.id);
  if (researchDigest(fresh) !== draft.researchDigest) throw new ImportedLeadError("The approved lead information changed. Review the current research and regenerate.", 409);
  await assertApprovedResearch({ ...context, lead: fresh, digest: draft.researchDigest });
  const eligibility = await leadEligibility(fresh, context.connection);
  const emailitEnrollment = draft.choice.provider === "emailit" && draft.campaignId
    && eligibility.emailitInitial?.campaignId === draft.campaignId ? eligibility.emailitInitial.enrollmentId : null;
  if (draft.choice.provider === "emailit" && !emailitEnrollment) {
    throw new ImportedLeadError("Emailit requires an eligible pending enrollment with recorded recipient permission in the selected campaign.", 409);
  }
  if ((fresh.fields.Email ?? "").trim().toLowerCase() !== draft.recipient) throw new ImportedLeadError("The recipient email changed.", 409);
  if (!emailitEnrollment && !eligibility.eligible) throw new ImportedLeadError(eligibility.reasons.join(" "), 409);
  const sender = await resolveSender(draft.choice);
  if (sender.email !== draft.sender) throw new ImportedLeadError("The selected sender changed. Save a new version before sending.", 409);
  return { sender, emailitEnrollment };
}

function isConflict(error: unknown) {
  const value = error as { code?: string; cause?: { code?: string } } | null;
  return (value?.code ?? value?.cause?.code) === "23505";
}

async function settle(context: ComposerContext, id: string, patch: Partial<typeof emails.$inferInsert>) {
  const [updated] = await db.update(emails).set(patch).where(and(emailScope(context.key), eq(emails.id, id))).returning();
  if (!updated) throw new ImportedLeadError("The delivery record is unavailable.", 409);
  return updated;
}

export async function mirrorOutreach(context: ComposerContext, row: InitialDraft) {
  return withCrmWrite(context.connection, async (tx) => {
    const [current] = await tx.select().from(emails).where(and(emailScope(context.key), eq(emails.id, row.id)));
    if (!current?.providerId) return row;
    await context.connection.update(context.lead.id, { [outreachHistoryField]: JSON.stringify({
      version: current.version, provider: current.choice.provider, emailId: current.providerId,
      rfcMessageId: current.messageId, threadId: current.threadId, status: current.status,
      providerStatus: current.providerStatus, createdAt: current.providerCreatedAt,
    }) });
    const [updated] = await tx.update(emails).set({ syncedAt: new Date() }).where(and(emailScope(context.key), eq(emails.id, row.id))).returning();
    return updated;
  });
}

export async function sendInitialEmail(context: ComposerContext, id: string, automatic: boolean) {
  const entry = await initialDraft(context, id);
  if (entry.status !== (automatic ? "draft" : "approved")) {
    throw new ImportedLeadError("Only the latest approved version can be sent manually. Automatic sending uses a new draft.", 409);
  }
  if (!await historyFieldAvailable(context)) throw new ImportedLeadError(`Add the ${outreachHistoryField} long-text field to the CRM table before sending.`, 409);
  const { emailitEnrollment } = await assertCanSend(context, entry, automatic);
  const origin = publicAppUrl();
  if (!origin || !/^https:\/\//i.test(origin)) throw new ImportedLeadError("Set a public HTTPS AgentSDR URL so recipients can unsubscribe.", 409);
  const optOut = unsubscribeUrl(entry.recipient);
  const postOptOut = unsubscribePostUrl(entry.recipient);
  validateEmailHtml(entry.content);
  const finalContent = {
    ...entry.content,
    Body_Text: `${entry.content.Body_Text}\n\nUnsubscribe: ${optOut}`,
    Body_HTML: renderEmailHtml(entry.content.Body_Text, optOut),
  };

  const claimed = await withCrmWrite(context.connection, async (tx) => {
    const [current] = await tx.select().from(emails).where(emailScope(context.key)).orderBy(desc(emails.version)).limit(1);
    if (current?.id !== id || current.status !== entry.status) throw new ImportedLeadError("The latest email changed. Reload before sending.", 409);
    if (emailitEnrollment && entry.campaignId) {
      await lockInitialCampaignRecipient(tx, entry.campaignId, entry.recipient);
      const [enrollment] = await tx.select({ status: outreachLeads.sequenceStatus, step: outreachLeads.currentStep })
        .from(outreachLeads).where(eq(outreachLeads.id, emailitEnrollment)).for("update");
      const [campaignSend] = await tx.select({ id: outreachEmails.id }).from(outreachEmails)
        .where(eq(outreachEmails.leadId, emailitEnrollment)).limit(1);
      if (campaignSend || enrollment?.status !== "pending" || enrollment.step !== 0) {
        throw new ImportedLeadError("The campaign already claimed or processed this recipient’s email.", 409);
      }
    }
    const [claim] = await tx.update(emails).set({
      status: "sending", attemptedAt: new Date(), finalContent, syncedAt: null, providerStatus: null,
    }).where(and(emailScope(context.key), eq(emails.id, id))).returning();

    if (entry.choice.provider === "gmail") {
      const [mailbox] = await tx.select().from(mailboxes)
        .where(and(inOrg(mailboxes), eq(mailboxes.id, entry.choice.mailboxId))).for("update");
      const now = new Date();
      if (mailbox?.status !== "connected" || mailbox.emailAddress !== entry.sender || !isWithinWorkingHours(mailbox.workingHours, now)) {
        throw new ImportedLeadError("The Gmail sender is unavailable or outside its sending hours.", 409);
      }
      const currentCount = isSameLocalDay(mailbox.sendCounterResetAt, now, mailbox.workingHours.timezone) ? mailbox.todayEmailsSent : 0;
      if (currentCount >= mailbox.dailySendLimit) throw new ImportedLeadError("The Gmail sender reached its daily sending limit.", 409);
      await tx.update(mailboxes).set({ todayEmailsSent: currentCount + 1, sendCounterResetAt: now }).where(eq(mailboxes.id, mailbox.id));
    }
    return claim;
  }).catch((error) => {
    if (isConflict(error)) throw new ImportedLeadError("An initial send for this lead or address is already recorded.", 409);
    throw error;
  });

  let receipt: Awaited<ReturnType<typeof dispatchEmail>>;
  try {
    const { sender } = await assertCanSend(context, claimed, automatic);
    receipt = await withApiUsage({ leadId: context.key, agent: "outreach", ...(claimed.campaignId ? { campaignId: claimed.campaignId } : {}) },
      () => dispatchEmail(sender, claimed.recipient, finalContent, postOptOut, claimed.id));
  } catch (error) {
    const uncertain = error instanceof InitialSendFailure && error.uncertain;
    const [released] = await db.update(emails).set({
      status: uncertain ? "uncertain" : entry.status,
      providerStatus: uncertain ? "confirmation_required" : "request_rejected",
      ...(uncertain ? {} : { finalContent: null }),
    }).where(and(emailScope(context.key), eq(emails.id, id), eq(emails.status, "sending"))).returning({ id: emails.id });
    if (!released) {
      const confirmed = await initialDraft(context, id);
      if (confirmed.providerId) return mirrorOutreach(context, confirmed).catch(() => confirmed);
    }
    if (!uncertain && entry.choice.provider === "gmail") {
      await db.update(mailboxes).set({ todayEmailsSent: sql`greatest(0, ${mailboxes.todayEmailsSent} - 1)` })
        .where(and(inOrg(mailboxes), eq(mailboxes.id, entry.choice.mailboxId), sql`${mailboxes.sendCounterResetAt} >= ${claimed.attemptedAt}`));
    }
    if (error instanceof ImportedLeadError) throw error;
    throw new ImportedLeadError(uncertain ? "The provider did not confirm the send. Refresh delivery before taking further action." : "The provider rejected the request. Check the sender settings.", 502);
  }

  const result = await db.transaction(async (tx) => {
    const [current] = await tx.select().from(emails).where(and(emailScope(context.key), eq(emails.id, id))).for("update");
    const pending = current.status === "sending" || current.status === "uncertain";
    const [saved] = await tx.update(emails).set({
      status: pending ? providerDeliveryState(receipt.status) : current.status,
      providerStatus: pending ? receipt.status : current.providerStatus,
      providerId: receipt.id, messageId: receipt.messageId ?? current.messageId,
      threadId: receipt.threadId, providerCreatedAt: receipt.createdAt,
      encryptedReceipt: encryptIntegrationCredential(JSON.stringify(receipt.raw)),
    }).where(and(emailScope(context.key), eq(emails.id, id))).returning();
    return saved;
  });
  return mirrorOutreach(context, result).catch(() => result);
}

export function providerDeliveryState(status: string): InitialStatus {
  if (["delivered", "loaded", "clicked"].includes(status)) return "delivered";
  if (["bounced", "complained"].includes(status)) return "bounced";
  if (["failed", "rejected", "suppressed", "canceled"].includes(status)) return "failed";
  return "accepted";
}

export async function applyEmailitStatus(providerId: string, status: string, draftId?: string, missingIsError = false) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(emails).where(and(inOrg(emails), sql`${emails.choice}->>'provider' = 'emailit'`,
      or(eq(emails.providerId, providerId), draftId ? and(eq(emails.id, draftId), sql`${emails.providerId} IS NULL`) : undefined),
    )).for("update");
    if (!row) {
      if (missingIsError) throw new ImportedLeadError("The delivery record is unavailable.", 404);
      return null;
    }
    if (!["sending", "uncertain", "accepted", "delivered", "bounced", "failed"].includes(row.status)) return null;
    const next = providerDeliveryState(status);
    if (next === "bounced" && row.status !== "bounced") {
      await suppressInTransaction(tx, { event: status === "complained" ? "complaint" : "hard_bounce", email: row.recipient,
        note: `Initial outreach delivery event: ${status}`, source: "initial_outreach", actor: { type: "integration", ref: "initial-outreach" } });
    }
    if (row.status === "bounced" || (row.status === "delivered" && next !== "bounced") ||
      (row.status === "failed" && next === "accepted") || (row.status === next && row.providerStatus === status)) return row;
    const [updated] = await tx.update(emails).set({ providerId, status: next, providerStatus: status, syncedAt: null })
      .where(and(inOrg(emails), eq(emails.id, row.id))).returning();
    return updated;
  });
}

export async function refreshInitialDelivery(context: ComposerContext, id: string) {
  let row = await initialDraft(context, id);
  if (row.choice.provider === "emailit" && row.providerId) {
    const remote = await lookupEmailit(row.providerId, row.choice);
    row = await applyEmailitStatus(row.providerId, remote.status, undefined, true) ?? row;
    if (!row.messageId && remote.message_id) row = await settle(context, id, { messageId: remote.message_id });
  } else if (row.choice.provider === "gmail" && row.attemptedAt && ["sending", "uncertain"].includes(row.status)) {
    const sender = await resolveSender(row.choice);
    if (sender.email !== row.sender) throw new ImportedLeadError("The Gmail sender changed.");
    const sent = await lookupGmail(sender.email, { to: row.recipient, subject: row.content.subject, id, after: row.attemptedAt });
    if (!sent) throw new ImportedLeadError("Gmail has no confirmed send yet. The send is still unconfirmed.", 409);
    row = await settle(context, id, {
      status: "accepted", providerStatus: "accepted", providerId: sent.id, messageId: sent.messageId,
      threadId: sent.threadId, providerCreatedAt: sent.sentAt?.toISOString() ?? null,
      encryptedReceipt: encryptIntegrationCredential(JSON.stringify(sent)), syncedAt: null,
    });
  }
  if (row.choice.provider === "emailit" && !row.providerId && ["sending", "uncertain"].includes(row.status)) {
    throw new ImportedLeadError("Emailit has not supplied an email ID. Check its email logs or wait for a signed delivery event.", 409);
  }
  return row.providerId ? mirrorOutreach(context, row) : row;
}

export async function initialReplies(context: ComposerContext, id: string) {
  const row = await initialDraft(context, id);
  if (row.choice.provider !== "gmail" || !row.threadId || !row.providerId) throw new ImportedLeadError("This email has no Gmail thread.");
  return gmailReplies(row.choice, row.sender, row.threadId, row.providerId);
}

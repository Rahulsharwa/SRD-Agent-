import "server-only";

import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { inboxContacts, inboxMessages, inboundEvents } from "@/lib/inbox/schema";
import { people } from "@/lib/leads/schema";
import { currentOrganizationId, inOrg, maybeCurrentOrganizationId, runInOrganization } from "@/lib/tenancy/scope";
import { parseAddressHeader } from "../addressHeader";
import { advanceLeadAfterSend } from "../leadProgress";
import { mailboxes, outreachCampaigns, outreachEmails, outreachLeads } from "../schema";
import { suppress } from "@/lib/suppression/service";
import { emailitJson, EmailitError, emailList, incomingEmail, providerEmailId, validRfcMessageId } from "./api";
import { emailitConnection, refreshEmailitReadiness } from "./connections";
import { ingestEmailitMessage, isEmailitCampaignSendCurrent, recordEmailitCampaignOutbound } from "./history";
import { sequenceApproval } from "./campaign";
import { isPersonDoNotContact } from "@/lib/crm/policies";
import { isSuppressed } from "../suppression";
import { suppressionFreshness } from "@/lib/suppression/freshness.server";
import { markDraftSent } from "../intelligence/personalization";
import { recordEmailEventSafely } from "@/lib/analytics/events.server";
import { emailEventTypeFor } from "@/lib/analytics/rules";
import { EmailitProvider } from "../provider";
import { unsubscribePostUrl } from "../render";
import { classifySendError } from "../sendErrors";
import { payloadHash, providerAccountId, safeRetryUntil, uncertainDecision, UNSETTLED_EMAIL_STATUSES, type UncertainDecision } from "../sendAttempts";
import { beginSendAttempt, finishSendAttempt, latestSendAttempt, SendFencedError } from "../sendAttempts.server";
import { recoveryHeld } from "@/lib/recovery/hold.server";

const MAX_ATTEMPTS = 8;
const terminal = ["bounced", "complained", "unsubscribed", "failed", "suppressed"];
export const handledEvents = new Set(["received", "accepted", "delivered", "loaded", "clicked", "bounced", "complained", "unsubscribed", "failed", "suppressed"].map((v) => "email." + v));

type ScheduledReply = { draftId: string; revision: number; key: string; actorId: string; sendAt: string };
export async function scheduleEmailitReply(reply: ScheduledReply) {
  const date = new Date(reply.sendAt);
  const delay = date.getTime() - Date.now();
  if (!Number.isFinite(delay) || delay < 60_000 || delay > 30 * 86_400_000) throw new EmailitError(400, "Schedule at least one minute and at most 30 days ahead.");
  const [row] = await db.insert(inboundEvents).values({
    organizationId: currentOrganizationId(), source: "emailit", eventType: "email.scheduled_reply",
    providerEventKey: `schedule:${reply.draftId}:${reply.revision}`, payload: { scheduledReply: reply }, retryAt: date,
  }).onConflictDoNothing({ target: [inboundEvents.organizationId, inboundEvents.providerEventKey] }).returning({ id: inboundEvents.id });
  if (!row) throw new EmailitError(409, "This draft version is already scheduled.");
  return row;
}

/** `eventId`, `occurredAt` and `machine` come from the webhook (analytics, plan §3.7); jobs queued before them lack them. */
type Job = { mailboxId: string; emailId: string; status: string; campaignSendId?: string; messageId?: string; eventId?: string; occurredAt?: string; machine?: boolean };
export async function enqueueEmailitJobs(jobs: Array<Job & { key: string }>) {
  if (jobs.length) await db.insert(inboundEvents).values(jobs.map(({ key, ...payload }) => ({
    organizationId: currentOrganizationId(), source: "emailit", eventType: payload.status,
    providerEventKey: `${payload.mailboxId}:${key}`, payload, processed: false, retryAt: sql`now()`,
  }))).onConflictDoNothing({ target: [inboundEvents.organizationId, inboundEvents.providerEventKey] });
}

export async function noteSignedWebhook(id: string) {
  const conn = await emailitConnection(id);
  const { emailitConnections } = await import("./schema");
  const [saved] = await db.update(emailitConnections).set({ webhookAt: new Date() })
    .where(and(eq(emailitConnections.mailboxId, id), eq(emailitConnections.encryptedCredentials, conn.config.encryptedCredentials))).returning();
  if (saved) await refreshEmailitReadiness({ ...conn, config: saved });
}

async function markReceived(id: string) {
  const conn = await emailitConnection(id);
  const { emailitConnections } = await import("./schema");
  const [saved] = await db.update(emailitConnections).set({ receivedAt: new Date() })
    .where(and(eq(emailitConnections.mailboxId, id), eq(emailitConnections.encryptedCredentials, conn.config.encryptedCredentials))).returning();
  if (saved) await refreshEmailitReadiness({ ...conn, config: saved });
}

/** A delivery event applied as if Emailit's webhook had brought it (the recovery run after a restore reads them back). */
export function applyEmailitDelivery(job: { mailboxId: string; emailId: string; status: string; campaignSendId?: string | null; messageId?: string | null; eventId?: string | null; occurredAt?: string | null }) {
  return delivery(job as Job);
}

async function delivery(job: Job) {
  const id = z.uuid().safeParse(job.campaignSendId);
  const [row] = await db.select({ email: outreachEmails, lead: outreachLeads, campaign: outreachCampaigns, recipient: people.email, from: mailboxes.emailAddress })
    .from(outreachEmails).innerJoin(outreachLeads, eq(outreachLeads.id, outreachEmails.leadId))
    .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
    .innerJoin(people, eq(people.id, outreachLeads.personId)).innerJoin(mailboxes, eq(mailboxes.id, outreachEmails.mailboxId))
    .where(and(inOrg(outreachCampaigns), inOrg(people), inOrg(mailboxes), eq(mailboxes.id, job.mailboxId),
      sql`(${outreachEmails.emailitMessageId} = ${job.emailId} or (${id.success ? id.data : null}::uuid = ${outreachEmails.id} and ${outreachEmails.emailitMessageId} is null))`));
  if (!row) return;
  const status = job.status.replace("email.", "");
  const now = new Date();
  // A provider record with our id settles an unsettled claim, including one waiting for a person (plan §6).
  const settled = (UNSETTLED_EMAIL_STATUSES as readonly string[]).includes(row.email.status);
  const currentStatus = row.email.emailitStatus;
  const patch = {
    emailitMessageId: job.emailId,
    emailitStatus: sql`case when ${outreachEmails.emailitStatus} in ('bounced','complained','unsubscribed','failed','suppressed') then ${outreachEmails.emailitStatus}
      when ${outreachEmails.emailitStatus} = 'delivered' and ${status} = 'accepted' then ${outreachEmails.emailitStatus}
      else ${status === "loaded" || status === "clicked" ? "delivered" : status} end`,
    ...(job.messageId ? { messageId: validRfcMessageId(job.messageId) } : {}),
    ...(status === "loaded" ? { emailitOpenedAt: sql`coalesce(${outreachEmails.emailitOpenedAt}, now())` } : {}),
    ...(status === "clicked" ? { emailitClickedAt: sql`coalesce(${outreachEmails.emailitClickedAt}, now())` } : {}),
    ...(settled ? { status: "sent" as const, sentAt: row.email.sentAt ?? now, threadId: `emailit:${row.lead.id}` } : {}),
  };
  const [saved] = await db.update(outreachEmails).set(patch).where(eq(outreachEmails.id, row.email.id)).returning();
  const eventType = emailEventTypeFor(status);
  if (eventType) {
    const occurred = job.occurredAt ? new Date(job.occurredAt) : null;
    await recordEmailEventSafely({
      emailId: row.email.id, provider: "emailit", providerEventId: job.eventId ?? `${job.emailId}:${eventType}`, type: eventType,
      occurredAt: occurred && Number.isFinite(occurred.getTime()) && occurred.getTime() <= Date.now() + 300_000 ? occurred : now, machine: job.machine,
    });
  }
  if (settled && saved.status === "sent" && row.email.draftId) await markDraftSent(row.email.draftId, row.email.id);
  if (row.recipient && ["bounced", "complained", "unsubscribed", "suppressed"].includes(status)) {
    await suppress({
      event: status === "bounced" ? "hard_bounce" : status === "complained" ? "complaint" : status === "unsubscribed" ? "unsubscribe" : "provider_suppressed",
      email: row.recipient, personId: row.lead.personId, note: `Emailit delivery event: ${status}`, source: "emailit", actor: { type: "integration", ref: "emailit" },
    });
  }
  if (status === "failed") {
    await db.update(outreachLeads).set({ nextSendAt: null, sequenceStatus: "failed", updatedAt: now })
      .where(and(eq(outreachLeads.id, row.lead.id), sql`${outreachLeads.sequenceStatus} in ('pending','initial_sent','in_follow_up')`));
  }
  if (!terminal.includes(saved.emailitStatus ?? currentStatus ?? "") && saved.status === "sent" && row.lead.currentStep === row.campaign.sequence.findIndex((step) => step.stepNumber === saved.stepNumber)) {
    await advanceLeadAfterSend(row.lead, row.campaign.sequence, job.mailboxId, saved.sentAt ?? now);
  }
  if (row.recipient && saved.status === "sent") {
    await recordEmailitCampaignOutbound({
    leadId: row.lead.id, campaignId: row.campaign.id, recipient: row.recipient, from: row.from, id: job.emailId,
    messageId: saved.messageId, subject: saved.subject ?? "", body: saved.body ?? "", html: saved.bodyHtml, deliveryStatus: saved.emailitStatus, date: saved.sentAt ?? now,
    });
    const key = `emailit:${currentOrganizationId()}:${job.emailId}`;
    await db.execute(sql`update crm_messages m set raw = m.raw || jsonb_build_object('deliveryStatus', ${saved.emailitStatus}::text)
      from crm_leads i where i.id = m.lead_id and i.organization_id = ${currentOrganizationId()}
        and m.smartlead_message_id = ${key}`);
  }
}

export async function recoverEmailitIncoming(id: string) {
  const conn = await emailitConnection(id);
  if (!conn.apiKey || conn.mailbox.status === "disabled") throw new EmailitError(409, "Reconnect Emailit first.");
  const list = await emailitJson(conn.apiKey, "emails?type=inbound&limit=100", emailList);
  const jobs = list.data.filter((row) => (Array.isArray(row.to) ? row.to : [row.to ?? ""])
    .flatMap(parseAddressHeader).some(({ email }) => email.endsWith("@" + conn.config.inboundDomain)))
    .map((row) => ({ mailboxId: id, emailId: row.id, status: "email.received", key: `received:${row.id}` }));
  await enqueueEmailitJobs(jobs);
  return jobs.length;
}

export async function assignEmailitMessage(id: string, providerId: string, enrollmentId: string) {
  const conn = await emailitConnection(id);
  if (!conn.apiKey) throw new EmailitError(409, "Reconnect Emailit first.");
  const [message] = await db.select({ id: inboxMessages.id }).from(inboxMessages)
    .innerJoin(inboxContacts, eq(inboxContacts.id, inboxMessages.contactId))
    .where(and(inOrg(inboxContacts), eq(inboxMessages.providerMessageKey, `emailit:${currentOrganizationId()}:${providerId}`),
      sql`${inboxMessages.raw}->>'mailboxId' = ${id} and ${inboxMessages.raw}->>'enrollmentId' is null`));
  if (!message) throw new EmailitError(409, "This unassigned message is unavailable.");
  const mail = await emailitJson(conn.apiKey, `emails/${providerId}`, incomingEmail);
  await ingestEmailitMessage({ id, address: conn.mailbox.emailAddress, domain: conn.config.inboundDomain }, mail, enrollmentId);
}

async function processJob(job: Job) {
  const conn = await emailitConnection(job.mailboxId);
  if (!conn.apiKey || conn.mailbox.status === "disabled") throw new EmailitError(409, "Emailit connection is disabled.");
  if (job.status !== "email.received") return delivery(job);
  const message = await emailitJson(conn.apiKey, `emails/${job.emailId}`, incomingEmail);
  if (message.id !== job.emailId) throw new EmailitError(502);
  const recipients = Array.isArray(message.to) ? message.to : [message.to];
  if (!recipients.flatMap(parseAddressHeader).some(({ email }) => email.endsWith("@" + conn.config.inboundDomain))) return;
  await ingestEmailitMessage({ id: conn.mailbox.id, address: conn.mailbox.emailAddress, domain: conn.config.inboundDomain }, message);
  await markReceived(conn.mailbox.id);
}

export async function drainEmailitJobs(limit = 12) {
  const organizationId = maybeCurrentOrganizationId();
  // Under a recovery hold a scheduled reply is left unclaimed (it would be refused and not retried); delivery events still apply.
  const held = await recoveryHeld();
  const jobs = await db.execute<{ id: string; organizationId: string; attempts: number; payload: Job & { scheduledReply?: ScheduledReply } }>(sql`
    update crm_webhook_events set attempts = attempts + 1, retry_at = now() + interval '3 minutes'
    where id in (
      select id from crm_webhook_events where source = 'emailit' and (${organizationId}::uuid is null or organization_id = ${organizationId}) and not processed and attempts < ${MAX_ATTEMPTS}
        and (${held}::boolean is false or not (payload ? 'scheduledReply'))
        and retry_at <= now()
      order by retry_at, created_at limit ${limit} for update skip locked
    )
    returning id, organization_id as "organizationId", attempts, payload
  `);
  for (const job of jobs) await runInOrganization(job.organizationId, async () => {
    const scope = and(inOrg(inboundEvents), eq(inboundEvents.id, job.id), eq(inboundEvents.attempts, job.attempts));
    try {
      if (job.payload.scheduledReply) {
        const reply = job.payload.scheduledReply;
        const { sendDraft } = await import("@/lib/crm/send");
        await sendDraft({ draftId: reply.draftId, revision: reply.revision, idempotencyKey: reply.key, requestId: job.id, actorRef: reply.actorId });
      } else {
        if (!providerEmailId.safeParse(job.payload.emailId).success) throw new EmailitError(400);
        await processJob(job.payload);
      }
      await db.update(inboundEvents).set({ processed: true, status: "ok", error: null, retryAt: null }).where(scope);
    } catch (error) {
      const delay = Math.min(3600, 15 * (2 ** job.attempts));
      await db.update(inboundEvents).set({ status: "error", error: error instanceof EmailitError ? `Emailit HTTP ${error.status}` : "Could not process Emailit event.",
        retryAt: !job.payload.scheduledReply && job.attempts < MAX_ATTEMPTS ? new Date(Date.now() + delay * 1000) : null }).where(scope);
    }
  });
  return jobs.length;
}

/**
 * Settles Emailit campaign sends left `scheduled` (the process died mid-send)
 * or `uncertain` (a timeout): the §6 flowchart (sendAttempts.ts). A provider
 * record carrying our send id settles it; otherwise, inside the safe retry
 * window, a send that is still permitted is replayed — the frozen payload, the
 * same idempotency key, the same mailbox and key; otherwise a person decides
 * (`manual_review`). Rows are claimed with SKIP LOCKED so two runs never
 * replay the same send.
 */
export async function reconcileEmailitCampaignSends(options: { now?: Date } = {}) {
  const rows = await db.execute<{ organizationId: string; mailboxId: string; sendId: string }>(sql`
    select c.organization_id as "organizationId", e.mailbox_id as "mailboxId", e.id as "sendId"
      from outreach_emails e join outreach_leads l on l.id = e.lead_id join outreach_campaigns c on c.id = l.campaign_id
    where c.emailit_mailbox_id = e.mailbox_id and e.status in ('scheduled', 'uncertain') and e.created_at < now() - interval '2 minutes'
    order by e.created_at asc limit 15
  `);
  const result = { checked: 0, accepted: 0, replayed: 0, manualReview: 0, waiting: 0 };
  for (const row of rows) await runInOrganization(row.organizationId, async () => {
    result.checked += 1;
    try {
      const outcome = await reconcileOne(row.mailboxId, row.sendId, options.now ?? new Date());
      if (outcome === "accept") result.accepted += 1;
      else if (outcome === "replay") result.replayed += 1;
      else if (outcome === "manual_review") result.manualReview += 1;
      else result.waiting += 1;
    } catch { /* An ambiguous send stays held for the next reconciliation. */ }
  });
  return result;
}

async function reconcileOne(mailboxId: string, sendId: string, now: Date): Promise<UncertainDecision> {
  const [row] = await db.select({ email: outreachEmails, lead: outreachLeads, campaign: outreachCampaigns, person: people.email, personId: people.id })
    .from(outreachEmails).innerJoin(outreachLeads, eq(outreachLeads.id, outreachEmails.leadId))
    .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
    .innerJoin(people, eq(people.id, outreachLeads.personId))
    .where(and(inOrg(outreachCampaigns), inOrg(people), eq(outreachEmails.id, sendId)));
  if (!row || !["scheduled", "uncertain"].includes(row.email.status)) return "wait";
  const { email, lead, campaign } = row;
  const recipient = email.recipient ?? row.person?.toLowerCase() ?? null;
  const conn = await emailitConnection(mailboxId);

  // 1. A provider record with our send id.
  let match: z.infer<typeof emailList>["data"][number] | undefined;
  let searched = false;
  if (conn.apiKey && recipient) {
    try {
      const query = new URLSearchParams({ type: "outbound", search: recipient, limit: "100" });
      const list = await emailitJson(conn.apiKey, `emails?${query}`, emailList);
      match = list.data.find((item) => item.meta?.agentsdr_campaign_send_id === sendId);
      searched = true;
    } catch { /* Not a full-access key, or Emailit unavailable: webhooks and the replay window only. */ }
  }
  if (match) {
    await delivery({ mailboxId, emailId: match.id, status: "email." + (match.status ?? "accepted"), campaignSendId: sendId });
    return "accept";
  }

  // 2. Still permitted, same account, payload intact?
  const last = await latestSendAttempt(sendId);
  const claimedAt = email.createdAt ?? now;
  const windowEnd = last?.safeRetryUntil ?? safeRetryUntil(claimedAt);
  const payload = recipient && email.subject !== null && email.body !== null ? {
    from: conn.mailbox.emailAddress, to: [recipient], subject: email.subject, text: email.body, html: email.bodyHtml,
    inReplyTo: email.inReplyTo, references: email.references, threadId: null,
  } : null;
  const sameAccount = Boolean(conn.apiKey && last && payload && email.payloadHash
    && last.providerAccountId === providerAccountId("emailit", mailboxId, conn.apiKey) && payloadHash(payload) === email.payloadHash);
  const onThisStep = campaign.sequence[lead.currentStep]?.stepNumber === email.stepNumber;
  const permitted = Boolean(recipient && onThisStep && conn.mailbox.status === "connected"
    && await isEmailitCampaignSendCurrent(lead.id, mailboxId, recipient, sequenceApproval(campaign))
    && !await isSuppressed(recipient) && !await isPersonDoNotContact(db, row.personId)
    && !(await suppressionFreshness(now)).pause);
  const decision = uncertainDecision({ match: false, searched, now, safeRetryUntil: windowEnd, permitted, sameAccount, idempotent: true });

  if (decision === "manual_review") {
    await db.update(outreachEmails).set({ status: "manual_review",
      error: "Delivery could not be confirmed and replaying it is no longer safe; waiting for a person to decide" })
      .where(and(eq(outreachEmails.id, sendId), eq(outreachEmails.status, email.status), eq(outreachEmails.leaseVersion, email.leaseVersion)));
    return decision;
  }
  if (decision !== "replay" || !payload || !lead.emailitRoute) return "wait";

  // 3. Replay: the frozen payload, the same key (the email id), the same mailbox and key.
  let attempt: Awaited<ReturnType<typeof beginSendAttempt>>;
  try {
    attempt = await beginSendAttempt({ emailId: sendId, leaseVersion: email.leaseVersion, provider: "emailit",
      providerAccountId: last!.providerAccountId, payload, kind: "replay" });
  } catch (error) {
    if (error instanceof SendFencedError) return "wait";
    throw error;
  }
  try {
    const sent = await EmailitProvider.sendEmail(mailboxId, lead.emailitRoute, {
      from: conn.mailbox.emailAddress, fromName: conn.mailbox.displayName, to: [recipient!], subject: payload.subject, text: payload.text,
      html: payload.html ?? undefined, inReplyTo: payload.inReplyTo ?? undefined, references: payload.references ?? undefined,
      unsubscribeUrl: unsubscribePostUrl(recipient!), sendId,
    });
    await finishSendAttempt(attempt.id, "accepted", { providerStatus: sent.providerStatus, providerMessageId: sent.id });
    await delivery({ mailboxId, emailId: sent.id, status: "email." + (sent.providerStatus ?? "accepted"), campaignSendId: sendId });
    await db.update(mailboxes).set({ todayEmailsSent: sql`${mailboxes.todayEmailsSent} + 1` }).where(and(inOrg(mailboxes), eq(mailboxes.id, mailboxId)));
    return "replay";
  } catch (error) {
    const failure = classifySendError(error);
    await finishSendAttempt(attempt.id, failure.kind === "uncertain" ? "uncertain" : "rejected", { error: failure.message });
    // A refused replay of an uncertain send proves nothing about the first call: a person decides.
    if (failure.kind !== "uncertain") {
      await db.update(outreachEmails).set({ status: "manual_review", error: `The replay was refused (${failure.message}); waiting for a person to decide` })
        .where(and(eq(outreachEmails.id, sendId), eq(outreachEmails.leaseVersion, email.leaseVersion), inArray(outreachEmails.status, ["scheduled", "uncertain"])));
      return "manual_review";
    }
    await db.update(outreachEmails).set({ status: "uncertain" })
      .where(and(eq(outreachEmails.id, sendId), eq(outreachEmails.leaseVersion, email.leaseVersion), eq(outreachEmails.status, "scheduled")));
    return "wait";
  }
}

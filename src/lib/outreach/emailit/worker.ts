import "server-only";

import { and, eq, sql } from "drizzle-orm";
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
import { ingestEmailitMessage, recordEmailitCampaignOutbound } from "./history";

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

type Job = { mailboxId: string; emailId: string; status: string; campaignSendId?: string; messageId?: string };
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
  const settled = row.email.status === "scheduled";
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
  const jobs = await db.execute<{ id: string; organizationId: string; attempts: number; payload: Job & { scheduledReply?: ScheduledReply } }>(sql`
    update crm_webhook_events set attempts = attempts + 1, retry_at = now() + interval '3 minutes'
    where id in (
      select id from crm_webhook_events where source = 'emailit' and (${organizationId}::uuid is null or organization_id = ${organizationId}) and not processed and attempts < ${MAX_ATTEMPTS}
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

export async function reconcileEmailitCampaignSends() {
  const rows = await db.execute<{ organizationId: string; mailboxId: string; sendId: string; email: string }>(sql`
    select c.organization_id as "organizationId", e.mailbox_id as "mailboxId", e.id as "sendId", p.email
      from outreach_emails e join outreach_leads l on l.id = e.lead_id join outreach_campaigns c on c.id = l.campaign_id
      join people p on p.id = l.person_id
    where c.emailit_mailbox_id = e.mailbox_id and e.status = 'scheduled' and e.created_at < now() - interval '2 minutes'
      and e.created_at > now() - interval '7 days' order by e.created_at desc limit 15
  `);
  for (const row of rows) await runInOrganization(row.organizationId, async () => {
    try {
      const conn = await emailitConnection(row.mailboxId);
      if (!conn.apiKey) return;
      const query = new URLSearchParams({ type: "outbound", ...(row.email ? { search: row.email } : {}), limit: "100" });
      const list = await emailitJson(conn.apiKey, `emails?${query}`, emailList);
      const match = list.data.find((item) => item.meta?.agentsdr_campaign_send_id === row.sendId);
      if (match) await delivery({ mailboxId: row.mailboxId, emailId: match.id, status: "email." + (match.status ?? "accepted"), campaignSendId: row.sendId });
    } catch { /* An ambiguous send stays held for the next reconciliation. */ }
  });
}

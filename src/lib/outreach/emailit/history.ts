import { renderEmailHtml } from "@/lib/initial-outreach/content";
import "server-only";

import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { htmlToPlainText } from "@/lib/email/htmlToText";
import { inboxContacts, inboxMessages } from "@/lib/inbox/schema";
import { people } from "@/lib/leads/schema";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { ingestInboundReplyInTransaction } from "@/lib/crm/conversations";
import { suppressInTransaction } from "@/lib/suppression/service";
import { parseAddressHeader } from "../addressHeader";
import { leadsInOrg } from "../orgScope";
import { outreachCampaigns, outreachEmails, outreachLeads } from "../schema";
import { permittedEmailitRecipient, sequenceApproval } from "./campaign";
import { validRfcMessageId, type incomingEmail } from "./api";
import type { z } from "zod";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
const outboundScope = (leadId: string) => and(leadsInOrg(), eq(outreachLeads.id, leadId));

export async function isEmailitCampaignSendCurrent(leadId: string, mailboxId: string, email: string, expectedApproval: string) {
  const [current] = await db.select({ lead: outreachLeads, campaign: outreachCampaigns, address: people.email })
    .from(outreachLeads).innerJoin(outreachCampaigns, eq(outreachLeads.campaignId, outreachCampaigns.id))
    .innerJoin(people, eq(outreachLeads.personId, people.id)).where(and(outboundScope(leadId), inOrg(people)));
  return Boolean(current && current.address?.toLowerCase() === email.toLowerCase() && current.campaign.status === "active"
    && current.campaign.emailitMailboxId === mailboxId && current.campaign.emailitApproval === expectedApproval && expectedApproval === sequenceApproval(current.campaign)
    && ["pending", "initial_sent", "in_follow_up"].includes(current.lead.sequenceStatus)
    && permittedEmailitRecipient(current.lead.emailitConsent, email));
}

async function inboxContact(tx: Transaction, email: string, mailbox: string, campaignId: string | null, inboundAt?: Date) {
  const [contact] = await tx.insert(inboxContacts).values({
    organizationId: currentOrganizationId(), email, mailbox, campaignId, lastReplyAt: inboundAt,
  }).onConflictDoUpdate({
    target: [inboxContacts.organizationId, inboxContacts.email],
    set: { mailbox, ...(campaignId ? { campaignId } : {}), ...(inboundAt ? { lastReplyAt: sql`greatest(${inboxContacts.lastReplyAt}, ${inboundAt.toISOString()}::timestamptz)` } : {}), updatedAt: new Date() },
  }).returning({ id: inboxContacts.id });
  return contact.id;
}

export async function recordEmailitCampaignOutbound(input: {
  leadId: string; campaignId: string; recipient: string; from: string; id: string; messageId: string | null; subject: string; body: string; html?: string | null; deliveryStatus?: string | null; date: Date;
}) {
  await db.transaction(async (tx) => {
    const contactId = await inboxContact(tx, input.recipient.toLowerCase(), input.from, input.campaignId);
    await tx.insert(inboxMessages).values({ contactId, direction: "outbound",
      providerMessageKey: `emailit:${currentOrganizationId()}:${input.id}`, subject: input.subject, bodyText: input.body,
      bodyHtml: input.html, fromEmail: input.from, toEmail: input.recipient, sentAt: input.date,
      raw: { provider: "emailit", providerEmailId: input.id, messageId: input.messageId, enrollmentId: input.leadId, campaignId: input.campaignId, deliveryStatus: input.deliveryStatus },
    }).onConflictDoNothing();
  });
}

function header(headers: Record<string, string>, name: string) {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1] ?? "";
}
function routingTokens(recipients: string[], domain: string) {
  return [...new Set(recipients.flatMap((value) => {
    const [local, host] = value.split("@");
    const token = /^reply\+([a-f0-9-]{36})$/.exec(local)?.[1];
    return host === domain && token && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(token) ? [token] : [];
  }))];
}

async function matchReply(tx: Transaction, sender: string, addresses: string[], mailboxId: string, domain: string, inReplyTo: string | null, refs: string[]) {
  const candidates = (conditions: ReturnType<typeof eq> | undefined) => tx.selectDistinct({
    id: outreachLeads.id, personId: outreachLeads.personId, campaignId: outreachLeads.campaignId, subject: outreachEmails.subject,
  }).from(outreachLeads).innerJoin(outreachCampaigns, eq(outreachLeads.campaignId, outreachCampaigns.id))
    .innerJoin(people, eq(outreachLeads.personId, people.id)).innerJoin(outreachEmails, eq(outreachEmails.leadId, outreachLeads.id))
    .where(and(inOrg(outreachCampaigns), inOrg(people), eq(outreachCampaigns.emailitMailboxId, mailboxId),
      // A lead at name+tag@host answers from name@host (Gmail and most
      // providers reply from the plain address). Safe because every stage
      // below also requires the reply to belong to that lead's own thread.
      sql`(lower(${people.email}) = ${sender} or regexp_replace(lower(${people.email}), '\\+[^@]*@', '@') = ${sender})`, conditions));
  const tokens = routingTokens(addresses, domain);
  const stages = [
    tokens.length ? inArray(outreachLeads.emailitRoute, tokens) : undefined,
    inReplyTo ? eq(outreachEmails.messageId, inReplyTo) : undefined,
    refs.length ? inArray(outreachEmails.messageId, refs) : undefined,
    inReplyTo || refs.length ? sql`exists (select 1 from crm_conversation_messages m join crm_conversations c
      on m.conversation_id = c.id where c.organization_id = ${currentOrganizationId()}
      and c.provider_thread_id = 'emailit:' || ${outreachLeads.id}::text
      and m.provider_message_id in (${sql.join([...(inReplyTo ? [inReplyTo] : []), ...refs].map((id) => sql`${id}`), sql`, `)}))` : undefined,
  ];
  for (const condition of stages) {
    if (!condition) continue;
    const matches = await candidates(condition);
    const unique = new Map(matches.map((item) => [item.id, item]));
    if (unique.size > 1) return null;
    if (unique.size === 1) return [...unique.values()][0];
  }
  return null;
}

export async function ingestEmailitMessage(mailbox: { id: string; address: string; domain: string }, input: z.infer<typeof incomingEmail>, assignedId?: string) {
  const headers = input.headers ?? {};
  const from = parseAddressHeader(input.from)[0];
  const to = (Array.isArray(input.to) ? input.to : [input.to]).flatMap(parseAddressHeader);
  if (!from || !to.some(({ email }) => email.endsWith("@" + mailbox.domain)) || from.email === mailbox.address) return;
  const inReplyTo = validRfcMessageId(header(headers, "in-reply-to").trim());
  const refs = (header(headers, "references").match(/<[^<>]+>/g) ?? []).map(validRfcMessageId).filter((id): id is string => Boolean(id)).slice(-30);
  const messageId = validRfcMessageId(input.message_id ?? header(headers, "message-id"));
  const body = (input.body?.text || (input.body?.html ? htmlToPlainText(input.body.html) : "") || "(Message has no text.)").slice(0, 50000);
  const bodyHtml = input.body?.html ? renderEmailHtml(body) : null;
  const subject = (input.subject ?? "").replace(/[\r\n]/g, " ").slice(0, 500);
  const when = new Date(input.created_at);
  const received = Number.isNaN(when.getTime()) ? new Date() : when;
  const automated = /^(?!no\b)\S+/i.test(header(headers, "auto-submitted").trim())
    || Boolean(header(headers, "x-autoreply") || header(headers, "x-autorespond"));
  const category = automated ? (/out of (?:the )?office|away from/i.test(subject) ? "out_of_office" : "automatic_response")
    : /^(?:please\s+)?(?:unsubscribe(?:\s+me)?|remove me(?: from your (?:list|emails))?|stop emailing me)[\s.!]*$/i.test(body.split("\n")[0].trim()) ? "unsubscribe" : "human";
  const key = `emailit:${currentOrganizationId()}:${input.id}`;
  await db.transaction(async (tx) => {
    const matched = assignedId ? (await tx.select({ id: outreachLeads.id, personId: outreachLeads.personId, campaignId: outreachLeads.campaignId })
      .from(outreachLeads).innerJoin(outreachCampaigns, eq(outreachLeads.campaignId, outreachCampaigns.id))
      .innerJoin(people, eq(outreachLeads.personId, people.id))
      .where(and(inOrg(outreachCampaigns), inOrg(people), eq(outreachCampaigns.emailitMailboxId, mailbox.id),
        eq(outreachLeads.id, assignedId), sql`lower(${people.email}) = ${from.email}`)).limit(1))[0]
      : await matchReply(tx, from.email, to.map(({ email }) => email), mailbox.id, mailbox.domain, inReplyTo, refs);
    if (assignedId && !matched) throw new Error("The enrollment must belong to this sender and Emailit connection.");
    const contactId = await inboxContact(tx, from.email, mailbox.address, matched?.campaignId ?? null, received);
    const raw = { provider: "emailit", providerEmailId: input.id, messageId, inReplyTo, references: refs, mailboxId: mailbox.id,
      to, category, enrollmentId: matched?.id ?? null, campaignId: matched?.campaignId ?? null,
      attachments: (input.attachments ?? []).slice(0, 50).map(({ filename, content_type, size }) => ({
        filename: filename?.split(/[\\/]/).at(-1)?.replace(/[\x00-\x1f]/g, "").slice(0, 255), contentType: content_type?.slice(0, 100), size,
      })),
    };
    const [created] = await tx.insert(inboxMessages).values({ contactId, direction: "inbound", providerMessageKey: key,
      fromEmail: from.email, toEmail: to[0]?.email, subject, bodyText: body, bodyHtml, sentAt: received, raw,
    }).onConflictDoNothing().returning({ id: inboxMessages.id });
    if (!created && assignedId) {
      const [stored] = await tx.select({ raw: inboxMessages.raw }).from(inboxMessages)
        .where(and(eq(inboxMessages.contactId, contactId), eq(inboxMessages.providerMessageKey, key))).for("update");
      if (stored?.raw && typeof stored.raw === "object" && "enrollmentId" in stored.raw && stored.raw.enrollmentId) {
        throw new Error("Emailit message was already assigned.");
      }
      await tx.update(inboxMessages).set({ raw }).where(and(eq(inboxMessages.contactId, contactId), eq(inboxMessages.providerMessageKey, key)));
    }
    if (!matched || (!created && !assignedId)) return;
    if (category === "unsubscribe") await suppressInTransaction(tx, { event: "unsubscribe", email: from.email, personId: matched.personId,
      note: "Emailit inbound request", source: "emailit_inbound", actor: { type: "integration", ref: "emailit" } });
    // Record the stop in the same transaction as the message.
    await tx.update(outreachLeads).set({ nextSendAt: null, emailitReplyCategory: category,
      sequenceStatus: sql`case when ${outreachLeads.sequenceStatus} in ('suppressed','bounced') then ${outreachLeads.sequenceStatus} else ${category === "unsubscribe" ? "suppressed" : "reply_received"} end`,
      updatedAt: new Date(),
    }).where(outboundScope(matched.id));
    if (category === "human") {
      await ingestInboundReplyInTransaction(tx, {
        personId: matched.personId, channel: "email", accountRef: mailbox.address, providerThreadId: `emailit:${matched.id}`,
        providerContactId: from.email, idempotencyKey: key, providerMessageId: messageId ?? input.id,
        subject, bodyText: body, bodyHtml, raw, sentAt: received, actorRef: "emailit",
      });
    }
  });
}

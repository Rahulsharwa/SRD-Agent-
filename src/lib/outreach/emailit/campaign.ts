import "server-only";

import { createHash } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { people } from "@/lib/leads/schema";
import { inOrg } from "@/lib/tenancy/scope";
import { publicAppUrl } from "@/lib/http/publicAppUrl";
import { hasPublicHttpsOrigin } from "../intelligence/policy";
import { mailboxes, outreachCampaigns, outreachEmails, outreachLeads } from "../schema";
import { leadsInOrg } from "../orgScope";
import { EmailitError } from "./api";
import { emailitConnection } from "./connections";

type Campaign = typeof outreachCampaigns.$inferSelect;
export function sequenceApproval(campaign: Pick<Campaign, "emailitMailboxId" | "sequence"> & Partial<Pick<Campaign, "intelligence">>) {
  return createHash("sha256").update(JSON.stringify([campaign.emailitMailboxId, campaign.sequence.map(({ stepNumber, subject, body, waitDays }) =>
    [stepNumber, subject, body, waitDays]), ...(campaign.intelligence ? [campaign.intelligence.revision] : [])])).digest("hex");
}

export function permittedEmailitRecipient(consent: typeof outreachLeads.$inferSelect.emailitConsent, address: string) {
  return Boolean(consent?.evidence && consent.email === address.trim().toLowerCase());
}

export async function approveEmailitSequence(id: string, expected: string) {
  await db.transaction(async (tx) => {
    const [current] = await tx.select().from(outreachCampaigns).where(and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, id))).for("update");
    if (!current?.emailitMailboxId || !current.sequence.length) throw new EmailitError(409, "Select Emailit and save the campaign sequence first.");
    if (sequenceApproval(current) !== expected) throw new EmailitError(409, "The sequence changed. Reload it before approving.");
    await tx.update(outreachCampaigns).set({ emailitApproval: expected }).where(eq(outreachCampaigns.id, id));
  });
}

export async function assertEmailitCampaignReady(campaign: Campaign) {
  const id = campaign.emailitMailboxId;
  if (!id) return;
  const connection = await emailitConnection(id);
  if (connection.mailbox.status !== "connected" || !connection.apiKey || !connection.config.apiVerified || !connection.config.sendingVerified) throw new EmailitError(409, "Verify the Emailit API key and sending domain first.");
  // Replies, bounces and complaints reach AgentSDR only through the signed webhook; without it a reply would not stop the follow-ups.
  if (!connection.config.webhookId || !connection.signingSecret || !connection.config.webhookAt) throw new EmailitError(409, "Set up the Emailit webhook and receive its signed test event before launching.");
  if (!campaign.sequence.length || campaign.emailitApproval !== sequenceApproval(campaign)) throw new EmailitError(409, "Approve the saved Emailit sequence before launching.");
  if (!hasPublicHttpsOrigin(publicAppUrl())) throw new EmailitError(409, "Configure the public HTTPS URL for unsubscribe links before sending.");
  const [lead] = await db.select({ id: outreachLeads.id }).from(outreachLeads).innerJoin(people, eq(people.id, outreachLeads.personId))
    .where(and(leadsInOrg(), inOrg(people), eq(outreachLeads.campaignId, campaign.id),
      sql`${outreachLeads.emailitConsent}->>'email' = lower(${people.email})`)).limit(1);
  if (!lead) throw new EmailitError(409, "Record permission for at least one enrolled recipient before launching.");
}

export async function updateEmailitConsent(campaignId: string, leadId: string, evidence: string, actorId: string) {
  const [lead] = await db.select({ email: people.email }).from(outreachLeads).innerJoin(people, eq(people.id, outreachLeads.personId))
    .where(and(leadsInOrg(), inOrg(people), eq(outreachLeads.campaignId, campaignId), eq(outreachLeads.id, leadId)));
  if (!lead?.email) throw new EmailitError(404, "This enrollment has no email address.");
  await db.update(outreachLeads).set({ emailitConsent: evidence ? { email: lead.email.trim().toLowerCase(), evidence, actorId, recordedAt: new Date().toISOString() } : null })
    .where(and(leadsInOrg(), eq(outreachLeads.id, leadId), eq(outreachLeads.campaignId, campaignId)));
}

/**
 * Records one permission statement for every open lead in the campaign that
 * has an email address and no recorded permission yet (an event's attendee
 * list, a form's opt-ins). Leads that already have permission keep theirs.
 * Returns how many were recorded.
 */
export async function recordCampaignConsent(campaignId: string, evidence: string, actorId: string) {
  const text = evidence.trim();
  if (text.length < 10) throw new EmailitError(400, "Say where the permission came from (at least 10 characters).");
  const recordedAt = new Date().toISOString();
  const rows = await db.update(outreachLeads).set({
    emailitConsent: sql`jsonb_build_object('email', lower(trim(${people.email})), 'evidence', ${text}::text, 'actorId', ${actorId}::text, 'recordedAt', ${recordedAt}::text)`,
  }).from(people).where(and(leadsInOrg(), inOrg(people), eq(people.id, outreachLeads.personId), eq(outreachLeads.campaignId, campaignId),
    sql`${outreachLeads.emailitConsent} is null and ${people.email} is not null and trim(${people.email}) <> ''`,
    sql`${outreachLeads.sequenceStatus} in ('pending', 'initial_sent', 'in_follow_up')`)).returning({ id: outreachLeads.id });
  return rows.length;
}

export async function emailitPermissionForCampaign(campaignId: string, email: string) {
  const [row] = await db.select({ consent: outreachLeads.emailitConsent }).from(outreachLeads).innerJoin(people, eq(people.id, outreachLeads.personId))
    .where(and(leadsInOrg(), inOrg(people), eq(outreachLeads.campaignId, campaignId), sql`lower(${people.email}) = ${email.trim().toLowerCase()}`));
  return permittedEmailitRecipient(row?.consent ?? null, email);
}

export async function findEmailitEnrollment(mailboxId: string, route: string) {
  const [row] = await db.select({ lead: outreachLeads, campaign: outreachCampaigns, email: people.email, company: outreachLeads.company })
    .from(outreachLeads).innerJoin(outreachCampaigns, eq(outreachLeads.campaignId, outreachCampaigns.id))
    .innerJoin(people, eq(outreachLeads.personId, people.id))
    .where(and(inOrg(outreachCampaigns), inOrg(people), eq(outreachCampaigns.emailitMailboxId, mailboxId), eq(outreachLeads.id, route)));
  if (!row) return null;
  const [root] = await db.select({ subject: outreachEmails.subject }).from(outreachEmails)
    .where(and(eq(outreachEmails.leadId, route), eq(outreachEmails.status, "sent"))).orderBy(asc(outreachEmails.stepNumber)).limit(1);
  return { ...row, rootSubject: root?.subject ?? null };
}

export async function usableEmailitMailbox(id: string) {
  const conn = await emailitConnection(id);
  if (conn.mailbox.provider !== "emailit" || conn.mailbox.status !== "connected" || !conn.apiKey) throw new EmailitError(409, "The Emailit connection is unavailable.");
  return { ...conn, apiKey: conn.apiKey };
}

export async function emailitMailboxForAddress(address: string) {
  const [mailbox] = await db.select({ id: mailboxes.id }).from(mailboxes).where(and(inOrg(mailboxes),
    eq(mailboxes.emailAddress, address), eq(mailboxes.provider, "emailit")));
  return mailbox?.id ?? null;
}


import "server-only";

import { createHash } from "node:crypto";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { crmConversationMessages, crmConversations, crmMeetings, crmRecords, crmSequenceRuns } from "@/lib/crm/schema";
import { isPersonDoNotContact } from "@/lib/crm/policies";
import { normalizeLinkedinSlug } from "@/lib/leads/identity";
import { people } from "@/lib/leads/schema";
import { permittedEmailitRecipient } from "@/lib/outreach/emailit/campaign";
import { outreachCampaigns, outreachEmails, outreachLeads, suppressionList } from "@/lib/outreach/schema";
import { inOrg } from "@/lib/tenancy/scope";
import type { BaserowConnection } from "./baserow";
import { importedLeadVerifications } from "./schema";
import { linkedinUrl, normalizedEmail, type Lead } from "./config";

async function matchingPeople(lead: Lead) {
  const email = normalizedEmail(lead.fields.Email);
  const profile = normalizeLinkedinSlug(linkedinUrl(lead.fields["LinkedIn URL"]));
  if (!email && !profile) return [];
  const matches = await db.select({ id: people.id }).from(people).where(and(inOrg(people), or(
    email ? sql`lower(${people.email}) = ${email}` : undefined,
    profile ? eq(people.linkedinUrl, profile) : undefined,
  )));
  return matches.map(({ id }) => id);
}

const enrollment = (personIds: string[]) => db.select({
  id: outreachLeads.id, name: outreachCampaigns.name, status: outreachLeads.sequenceStatus, step: outreachLeads.currentStep,
  campaignId: outreachCampaigns.id, currentStep: outreachLeads.currentStep, consent: outreachLeads.emailitConsent,
  campaignStatus: outreachCampaigns.status, date: outreachLeads.updatedAt,
}).from(outreachLeads).innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
  .where(and(inOrg(outreachCampaigns), inArray(outreachLeads.personId, personIds)));

const sequenceHistory = (personIds: string[]) => db.select({
  id: crmSequenceRuns.id, status: crmSequenceRuns.status, step: crmSequenceRuns.currentStepPosition, date: crmSequenceRuns.updatedAt,
}).from(crmSequenceRuns).innerJoin(crmRecords, eq(crmRecords.id, crmSequenceRuns.crmRecordId))
  .where(and(inOrg(crmSequenceRuns), inOrg(crmRecords), inArray(crmRecords.personId, personIds)));

export async function leadActivity(lead: Lead) {
  const ids = await matchingPeople(lead);
  const [campaigns, sequences, messages, meetings, emails] = await Promise.all([
    enrollment(ids).orderBy(desc(outreachLeads.updatedAt)).limit(30)
      .then((rows) => rows.map(({ id, name, status, step, campaignStatus, date }) => ({ id, name, status, step, campaignStatus, date }))),
    sequenceHistory(ids).orderBy(desc(crmSequenceRuns.updatedAt)).limit(30),
    db.select({ id: crmConversationMessages.id, subject: crmConversationMessages.subject, direction: crmConversationMessages.direction, channel: crmConversationMessages.channel, body: sql<string>`left(${crmConversationMessages.bodyText}, 4000)`, date: crmConversationMessages.sentAt })
      .from(crmConversationMessages).innerJoin(crmConversations, eq(crmConversations.id, crmConversationMessages.conversationId))
      .where(and(inOrg(crmConversations), inArray(crmConversations.personId, ids)))
      .orderBy(desc(crmConversationMessages.sentAt)).limit(30),
    db.select({ id: crmMeetings.id, date: crmMeetings.startAt, status: crmMeetings.status, outcome: crmMeetings.outcome })
      .from(crmMeetings).where(and(inOrg(crmMeetings), inArray(crmMeetings.personId, ids))).orderBy(desc(crmMeetings.startAt)).limit(30),
    db.select({ id: outreachEmails.id, subject: outreachEmails.subject, body: sql<string>`left(${outreachEmails.body}, 4000)`, status: outreachEmails.status, date: outreachEmails.sentAt })
      .from(outreachEmails).innerJoin(outreachLeads, eq(outreachLeads.id, outreachEmails.leadId))
      .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
      .where(and(inOrg(outreachCampaigns), inArray(outreachLeads.personId, ids))).orderBy(desc(outreachEmails.sentAt)).limit(30),
  ]);
  return { campaigns, sequences, messages, meetings, emails };
}

export function emailDigest(email: string) {
  return createHash("sha256").update(email).digest("hex");
}

export async function leadEligibility(lead: Lead, connection: Pick<BaserowConnection, "origin" | "target">) {
  const email = normalizedEmail(lead.fields.Email);
  const ids = await matchingPeople(lead);
  const [suppression, policies, campaigns, sequences, verified] = await Promise.all([
    email ? db.select({ id: suppressionList.id }).from(suppressionList)
      .where(and(inOrg(suppressionList), sql`lower(${suppressionList.email}) = ${email}`)).limit(1) : [],
    Promise.all(ids.map((id) => isPersonDoNotContact(db, id))),
    enrollment(ids),
    sequenceHistory(ids),
    db.select({ status: importedLeadVerifications.status, emailDigest: importedLeadVerifications.emailDigest })
      .from(importedLeadVerifications).where(and(inOrg(importedLeadVerifications), eq(importedLeadVerifications.origin, connection.origin),
        eq(importedLeadVerifications.tableId, connection.target), eq(importedLeadVerifications.rowId, lead.id))),
  ]);
  const activeEnrollments = campaigns.filter((item) => ["active", "paused"].includes(item.campaignStatus)
    && ["pending", "initial_sent", "in_follow_up", "reply_processing"].includes(item.status));
  const crmEnrolled = sequences.some(({ status }) => ["active", "paused"].includes(status));
  const importedEnrollment = ["active", "paused", "enrolled"].includes((lead.fields["Campaign Status"] ?? "").trim().toLowerCase());
  const alreadyEnrolled = activeEnrollments.length > 0 || crmEnrolled || importedEnrollment;
  const suppressed = suppression.length > 0 || policies.some(Boolean) || ["suppressed", "opted out", "yes", "true"].includes((lead.fields["Contact Suppression"] ?? "").trim().toLowerCase())
    || ["opt out", "opted out", "unsubscribe", "unsubscribed"].includes((lead.fields["Reply Status"] ?? "").trim().toLowerCase());
  const reasons = [];
  if (!lead.fields.Name?.trim() || !lead.fields.Company?.trim() || !email) reasons.push("Name, company, and a valid email are required.");
  if (ids.length > 1) reasons.push("The email and profile match different existing contacts.");
  if (suppressed) reasons.push("The contact has opted out or is suppressed.");
  if (lead.fields["Email Verification"] !== "Verified" || normalizedEmail(lead.fields["Verified Email"]) !== email || !email
    || verified[0]?.status !== "Verified" || verified[0].emailDigest !== emailDigest(email)) reasons.push("The current email must pass verification.");
  const selected = activeEnrollments.length === 1 ? activeEnrollments[0] : undefined;
  const emailitInitial = reasons.length === 0 && !crmEnrolled && !importedEnrollment && selected
    && selected.campaignStatus === "active" && selected.status === "pending" && selected.currentStep === 0
    && permittedEmailitRecipient(selected.consent, email)
    ? { campaignId: selected.campaignId, enrollmentId: selected.id } : null;
  if (alreadyEnrolled) reasons.push("The contact is already in an active or paused campaign or sequence.");
  return { emailitInitial, eligible: reasons.length === 0, reasons, suppressed, alreadyEnrolled };
}

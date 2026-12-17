import "server-only";

import { createHash } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { baserowConnection, crmTable, withCrmWrite } from "@/lib/imported-leads/baserow";
import { contactFields, normalizedEmail, reportFields, type Lead } from "@/lib/imported-leads/config";
import { leadEligibility } from "@/lib/imported-leads/activity";
import { ImportedLeadError } from "@/lib/imported-leads/errors";
import { writeImportedLeadSequence } from "@/lib/imported-leads/operations";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { renderEmailHtml, validateEmailHtml, type EmailContent, type ProviderChoice } from "./content";
import { resolveSender, senderOptions } from "./providers";
import { initialEmails as emails, initialResearchApprovals as approvals } from "./schema";
import { getInitialCampaign, initialSendingSettings } from "./settings";

export type InitialDraft = typeof emails.$inferSelect;
export type ComposerContext = Awaited<ReturnType<typeof initialOutreachContext>>;

export function researchDigest(lead: Lead) {
  return createHash("sha256").update(JSON.stringify([...contactFields, ...reportFields].map((field) => lead.fields[field] ?? ""))).digest("hex");
}

export function emailScope(key: string) {
  return and(inOrg(emails), eq(emails.leadKey, key));
}

export function publicDraft({ id, version, recipient, content, choice, sender, campaignId, status, createdAt, approvedAt, attemptedAt,
  finalContent, providerId, messageId, threadId, providerStatus, providerCreatedAt, syncedAt }: InitialDraft) {
  return { id, version, recipient, content, choice, sender, campaignId, status,
    createdAt: createdAt.toISOString(), approvedAt: approvedAt?.toISOString() ?? null, attemptedAt: attemptedAt?.toISOString() ?? null,
    finalContent, providerId, messageId, threadId, providerStatus, providerCreatedAt, syncedAt: syncedAt?.toISOString() ?? null };
}
export type PublicInitialDraft = ReturnType<typeof publicDraft>;

export async function initialOutreachContext(id: number, tableRef?: string) {
  const connection = await baserowConnection();
  if (tableRef && connection.tableRef !== tableRef) throw new ImportedLeadError("The CRM table changed. Reload the lead.", 409);
  await crmTable(connection);
  const lead = await connection.row(id);
  return { connection, lead, key: `${connection.tableRef}:${id}`, digest: researchDigest(lead) };
}

function hasResearch(lead: Lead) {
  return Boolean(lead.fields["Research Summary"]?.trim() &&
    ["Complete", "Partial"].includes(lead.fields["Research Status"] ?? ""));
}

export async function researchIsApproved(key: string, digest: string) {
  const [approval] = await db.select({ digest: approvals.digest }).from(approvals)
    .where(and(inOrg(approvals), eq(approvals.leadKey, key)));
  return approval?.digest === digest;
}

export async function approveResearch(context: ComposerContext, digest: string, userId: string) {
  if (digest !== context.digest || !hasResearch(context.lead)) throw new ImportedLeadError("The research is missing or changed. Review it again.", 409);
  await withCrmWrite(context.connection, async (tx) => {
    const fresh = await context.connection.row(context.lead.id);
    if (researchDigest(fresh) !== digest) throw new ImportedLeadError("The research changed. Review it again.", 409);
    const approval = { digest, approvedBy: userId, approvedAt: new Date() };
    await tx.insert(approvals).values({ organizationId: currentOrganizationId(), leadKey: context.key, ...approval }).onConflictDoUpdate({
      target: [approvals.organizationId, approvals.leadKey], set: approval,
    });
  });
}

export async function composerState(context: ComposerContext) {
  const [versions, settings, senders, approved, eligibility] = await Promise.all([
    db.select().from(emails).where(emailScope(context.key)).orderBy(desc(emails.version)).limit(40),
    initialSendingSettings(), senderOptions(), researchIsApproved(context.key, context.digest),
    leadEligibility(context.lead, context.connection),
  ]);
  return { versions: versions.map(publicDraft), settings, senders, approved, researchAvailable: hasResearch(context.lead),
    digest: context.digest, tableRef: context.connection.tableRef, recipient: normalizedEmail(context.lead.fields.Email), eligibility };
}
export type ComposerState = Awaited<ReturnType<typeof composerState>>;

export async function assertApprovedResearch(context: ComposerContext) {
  if (!hasResearch(context.lead) || !await researchIsApproved(context.key, context.digest)) {
    throw new ImportedLeadError("Review and approve the current lead research first.", 409);
  }
}

/**
 * The first email, written by the Sequence writer (Agent 05) like every other
 * email: it writes all five, the first becomes this draft and the other four
 * come back as suggestions for the follow-ups (shown, never sent from here).
 */
export async function generateInitialEmail(context: ComposerContext, organizationName: string, signal: AbortSignal) {
  await assertApprovedResearch(context);
  const eligibility = await leadEligibility(context.lead, context.connection);
  if (eligibility.suppressed) throw new ImportedLeadError("This contact has opted out or is suppressed.");
  const [first, ...rest] = await writeImportedLeadSequence(context.connection, context.lead, organizationName, signal);
  const content: EmailContent = {
    subject: first.subject, Body_Text: first.bodyText, Body_HTML: renderEmailHtml(first.bodyText),
    personalization_summary: first.whyThisPerson.slice(0, 1500), recommended_sales_angle: (first.approach || first.angle).slice(0, 1500),
  };
  return { content: { ...content, Body_HTML: validateEmailHtml(content) },
    followUps: rest.map(({ step, angle, subject, bodyText }) => ({ step, angle, subject, bodyText })) };
}

export type FollowUpSuggestion = Awaited<ReturnType<typeof generateInitialEmail>>["followUps"][number];

export async function saveInitialDraft(context: ComposerContext, input: {
  baseVersion: number; content: EmailContent; choice: ProviderChoice; campaignId: string | null;
}, userId: string) {
  await assertApprovedResearch(context);
  const sender = await resolveSender(input.choice);
  if (input.campaignId) await getInitialCampaign(input.campaignId);
  let html: string;
  try { html = validateEmailHtml(input.content); }
  catch { throw new ImportedLeadError("The email must use matching plain text and the standard safe HTML format.", 400); }
  return withCrmWrite(context.connection, async (tx) => {
    const contact = await context.connection.row(context.lead.id);
    if (researchDigest(contact) !== context.digest) throw new ImportedLeadError("The lead changed. Reload and review before saving.", 409);
    const [latest] = await tx.select().from(emails).where(emailScope(context.key)).orderBy(desc(emails.version)).limit(1);
    if ((latest?.version ?? 0) !== input.baseVersion) throw new ImportedLeadError("A newer draft exists. Reload before saving.", 409);
    if (latest && !["draft", "approved", "rejected"].includes(latest.status)) {
      throw new ImportedLeadError("This lead already has an initial email with a recorded send attempt.", 409);
    }
    const [created] = await tx.insert(emails).values({
      organizationId: currentOrganizationId(), leadKey: context.key, researchDigest: context.digest,
      recipient: normalizedEmail(contact.fields.Email), version: input.baseVersion + 1, content: { ...input.content, Body_HTML: html },
      choice: input.choice, sender: sender.email, campaignId: input.campaignId, createdBy: userId,
    }).returning();
    return created;
  });
}

export async function initialDraft(context: ComposerContext, id: string) {
  const [draft] = await db.select().from(emails).where(and(emailScope(context.key), eq(emails.id, id)));
  if (!draft) throw new ImportedLeadError("Email version unavailable.", 404);
  return draft;
}

export async function updateDraftReview(context: ComposerContext, id: string, status: "approved" | "rejected", userId: string | null) {
  return withCrmWrite(context.connection, async (tx) => {
    const [draft] = await tx.select().from(emails).where(emailScope(context.key)).orderBy(desc(emails.version)).limit(1);
    if (!draft || draft.id !== id || !["draft", "approved"].includes(draft.status) || draft.researchDigest !== context.digest) {
      throw new ImportedLeadError("Review the latest draft for the current lead research.", 409);
    }
    const approval = status === "approved" ? { approvedAt: new Date(), approvedBy: userId } : { approvedAt: null, approvedBy: null };
    const [result] = await tx.update(emails).set({ status, ...approval }).where(and(emailScope(context.key), eq(emails.id, id))).returning();
    return result;
  });
}

import "server-only";
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { organizations } from "@/lib/auth/schema";
import { baserowClientFor } from "@/lib/baserow/connections.server";
import type { FetchLike } from "@/lib/baserow/client";
import { baserowTables, baserowWorkspaces } from "@/lib/baserow/schema";
import { crmDrafts, crmPersonContactPolicies, crmRecords } from "@/lib/crm/schema";
import { db } from "@/lib/db";
import { normalizeEmail } from "@/lib/leads/identity";
import { people } from "@/lib/leads/schema";
import { emailitJson, emailList } from "@/lib/outreach/emailit/api";
import { emailitConnection } from "@/lib/outreach/emailit/connections";
import { applyEmailitDelivery, recoverEmailitIncoming } from "@/lib/outreach/emailit/worker";
import { listSentSince, type SentListing } from "@/lib/outreach/gmail";
import { advanceLeadAfterSend, SENDING_LEAD_STATUSES } from "@/lib/outreach/leadProgress";
import { mailboxes, outreachCampaigns, outreachEmails, outreachLeads, suppressionList } from "@/lib/outreach/schema";
import { isPlatformConnected } from "@/lib/platform/credentials";
import { suppress } from "@/lib/suppression/service";
import type { SuppressionEvent } from "@/lib/suppression/rules";
import { inOrg, runInOrganization } from "@/lib/tenancy/scope";

/**
 * The recovery run after a database restore (docs/baserow-cloud/plan.md §8,
 * `scripts/recover-after-restore.ts`). The restored database has forgotten
 * everything after the restore point; the providers and Baserow have not. For
 * each organization, in this order:
 *
 *  1. Gmail: every mailbox's Sent folder since the restore point. A campaign
 *     email (it carries X-AgentSDR-Send-Id) whose row exists is settled as
 *     sent; one whose row the restore lost is recorded as sent on its lead's
 *     current step, and the lead moves on — so the scheduler never sends that
 *     step again. When the address belongs to more than one sending lead, each
 *     one's step is held for a person (`manual_review`). Mail without the
 *     header (CRM replies, mail typed in Gmail) cannot be placed: the person's
 *     automatic CRM follow-ups go to Action required instead.
 *  2. Emailit: every recipient still in an Emailit campaign is looked up; each
 *     send of ours is settled or recorded the same way, and its delivery
 *     status re-applied (bounces, complaints, unsubscribes suppress).
 *     Inbound mail is re-read (the last 100 per mailbox).
 *  3. Baserow: Suppressions and the Leads table's Do Not Contact are read back
 *     and every one PostgreSQL lacks is applied again. This only ever adds;
 *     a suppression cleared after the restore point stays (the safe side).
 *
 * Without `apply` nothing is written and the report says what would be done.
 * Matching is in time order, oldest first, so a lead that got two steps since
 * the restore point moves two steps.
 */

export type RecoveryDeps = {
  listGmailSent?: typeof listSentSince;
  baserowFetch?: FetchLike;
};

export type RecoveryOptions = { since: Date; apply: boolean; organizationIds?: string[]; deps?: RecoveryDeps };

type Counts = Record<string, number>;
export type OrganizationRecovery = {
  organizationId: string;
  gmail: Counts & { truncated: number };
  emailit: Counts;
  baserow: Counts;
  errors: string[];
};
export type RecoveryReport = {
  since: string;
  apply: boolean;
  startedAt: string;
  finishedAt: string;
  organizations: OrganizationRecovery[];
  /** Problems that should keep the hold: a mailbox or table that could not be read, a listing that was cut short. */
  blocking: number;
};

const EMAILIT_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

export async function runRecovery(options: RecoveryOptions): Promise<RecoveryReport> {
  const startedAt = new Date();
  const orgIds = options.organizationIds?.length
    ? options.organizationIds
    : (await db.select({ id: organizations.id }).from(organizations).orderBy(asc(organizations.createdAt))).map((o) => o.id);
  const report: RecoveryReport = { since: options.since.toISOString(), apply: options.apply, startedAt: startedAt.toISOString(), finishedAt: "", organizations: [], blocking: 0 };
  for (const organizationId of orgIds) {
    const org: OrganizationRecovery = {
      organizationId,
      gmail: { mailboxes: 0, read: 0, settled: 0, recorded: 0, alreadyKnown: 0, heldForReview: 0, unmatched: 0, untagged: 0, draftsHeld: 0, truncated: 0 },
      emailit: { mailboxes: 0, recipients: 0, found: 0, settled: 0, recorded: 0, unmatched: 0, inbound: 0 },
      baserow: { workspaces: 0, suppressionsRead: 0, suppressionsAdded: 0, doNotContactAdded: 0 },
      errors: [],
    };
    await runInOrganization(organizationId, async () => {
      await recoverGmail(org, options);
      await recoverEmailit(org, options);
      await recoverBaserow(org, options);
    });
    report.blocking += org.errors.length + org.gmail.truncated;
    report.organizations.push(org);
  }
  report.finishedAt = new Date().toISOString();
  return report;
}

/* ------------------------------------------------------------------ campaign sends */

type Placement = { kind: "known"; emailId: string } | { kind: "lead"; leadId: string } | { kind: "ambiguous"; leadIds: string[] } | { kind: "none" };

/** Which outreach row or lead a campaign send of ours belongs to. */
async function place(sendId: string | null, recipient: string | null, provider: "gmail" | "emailit", mailboxId: string, providerMessageId: string): Promise<Placement> {
  // Already recorded (by an earlier recovery run, or the send itself): never placed on a later step.
  const [recorded] = await db.select({ id: outreachEmails.id }).from(outreachEmails)
    .innerJoin(outreachLeads, eq(outreachLeads.id, outreachEmails.leadId))
    .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
    .where(and(inOrg(outreachCampaigns), eq(outreachEmails.mailboxId, mailboxId),
      provider === "gmail" ? eq(outreachEmails.gmailMessageId, providerMessageId) : eq(outreachEmails.emailitMessageId, providerMessageId)));
  if (recorded) return { kind: "known", emailId: recorded.id };
  if (sendId && z.uuid().safeParse(sendId).success) {
    const [row] = await db.select({ id: outreachEmails.id }).from(outreachEmails)
      .innerJoin(outreachLeads, eq(outreachLeads.id, outreachEmails.leadId))
      .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
      .where(and(inOrg(outreachCampaigns), eq(outreachEmails.id, sendId)));
    if (row) return { kind: "known", emailId: row.id };
  }
  if (!recipient) return { kind: "none" };
  const leads = await db.select({ id: outreachLeads.id, mailboxId: outreachLeads.mailboxId }).from(outreachLeads)
    .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
    .innerJoin(people, eq(people.id, outreachLeads.personId))
    .where(and(inOrg(outreachCampaigns), inOrg(people), sql`lower(${people.email}) = ${recipient}`,
      inArray(outreachLeads.sequenceStatus, SENDING_LEAD_STATUSES),
      provider === "emailit" ? eq(outreachCampaigns.emailitMailboxId, mailboxId) : isNull(outreachCampaigns.emailitMailboxId)));
  const fitting = leads.filter((lead) => !lead.mailboxId || lead.mailboxId === mailboxId);
  if (fitting.length === 1) return { kind: "lead", leadId: fitting[0].id };
  if (fitting.length > 1) return { kind: "ambiguous", leadIds: fitting.map((lead) => lead.id) };
  return { kind: "none" };
}

async function leadWithCampaign(leadId: string) {
  const [row] = await db.select({ lead: outreachLeads, campaign: outreachCampaigns }).from(outreachLeads)
    .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
    .where(and(inOrg(outreachCampaigns), eq(outreachLeads.id, leadId)));
  return row ?? null;
}

/** A Gmail send whose row exists: settled as sent (like sendReconcile.ts), the lead moved on if it is still on that step. */
async function settleKnownGmail(emailId: string, mailboxId: string, message: SentListing, apply: boolean): Promise<"settled" | "known"> {
  const [row] = await db.select({ email: outreachEmails, lead: outreachLeads, campaign: outreachCampaigns }).from(outreachEmails)
    .innerJoin(outreachLeads, eq(outreachLeads.id, outreachEmails.leadId))
    .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
    .where(and(inOrg(outreachCampaigns), eq(outreachEmails.id, emailId)));
  if (!row || row.email.status === "sent") return "known";
  if (!apply) return "settled";
  const sentAt = message.sentAt ?? new Date();
  const [settled] = await db.update(outreachEmails)
    .set({ status: "sent", sentAt, error: null, gmailMessageId: message.id, messageId: message.messageId, threadId: message.threadId })
    .where(and(eq(outreachEmails.id, emailId), eq(outreachEmails.status, row.email.status))).returning({ id: outreachEmails.id });
  const onThisStep = row.campaign.sequence[row.lead.currentStep]?.stepNumber === row.email.stepNumber;
  if (settled && onThisStep) await advanceLeadAfterSend(row.lead, row.campaign.sequence, mailboxId, sentAt);
  return "settled";
}

/**
 * A send whose row the restore lost: recorded on the lead's current step.
 * Gmail rows are written as sent and the lead moves on; Emailit rows are
 * written as claimed and settled by the delivery event (which also moves the
 * lead and copies it to the CRM). Returns null when the lead has no step left.
 */
async function recordLost(leadId: string, mailboxId: string, provider: "gmail" | "emailit", sent: { at: Date; subject: string | null; recipient: string;
  gmail?: SentListing; emailitId?: string }, apply: boolean): Promise<"recorded" | "known" | null> {
  const row = await leadWithCampaign(leadId);
  const step = row?.campaign.sequence[row.lead.currentStep];
  if (!row || !step) return null;
  const [existing] = await db.select().from(outreachEmails).where(and(eq(outreachEmails.leadId, leadId), eq(outreachEmails.stepNumber, step.stepNumber)));
  if (existing?.status === "sent") return "known";
  if (!apply) return "recorded";
  const note = "Recorded by the recovery run after a database restore: the provider shows it sent";
  if (provider === "gmail") {
    const g = sent.gmail!;
    const values = { status: "sent" as const, sentAt: sent.at, error: null, gmailMessageId: g.id, messageId: g.messageId, threadId: g.threadId };
    if (existing) await db.update(outreachEmails).set(values).where(eq(outreachEmails.id, existing.id));
    else await db.insert(outreachEmails).values({ leadId, mailboxId, stepNumber: step.stepNumber, subject: sent.subject, recipient: sent.recipient, createdAt: sent.at, ...values })
      .onConflictDoNothing();
    await advanceLeadAfterSend(row.lead, row.campaign.sequence, mailboxId, sent.at);
    return "recorded";
  }
  let id = existing?.id;
  if (existing) {
    await db.update(outreachEmails).set({ status: "scheduled", error: note, emailitMessageId: null }).where(eq(outreachEmails.id, existing.id));
  } else {
    const [inserted] = await db.insert(outreachEmails).values({ leadId, mailboxId, stepNumber: step.stepNumber, subject: sent.subject, recipient: sent.recipient,
      status: "scheduled", error: note, createdAt: sent.at }).onConflictDoNothing().returning({ id: outreachEmails.id });
    id = inserted?.id;
  }
  if (id) await applyEmailitDelivery({ mailboxId, emailId: sent.emailitId!, status: "email.accepted", campaignSendId: id });
  return "recorded";
}

/** More than one sending lead for the address: each one's current step waits for a person, so none is sent twice. */
async function holdForReview(leadIds: string[], mailboxId: string, recipient: string, apply: boolean): Promise<number> {
  let held = 0;
  for (const leadId of leadIds) {
    const row = await leadWithCampaign(leadId);
    const step = row?.campaign.sequence[row.lead.currentStep];
    if (!row || !step) continue;
    held += 1;
    if (!apply) continue;
    const error = "After a database restore, a campaign email to this address was found in Sent and could not be matched to one campaign; check it was not already sent";
    await db.insert(outreachEmails).values({ leadId, mailboxId, stepNumber: step.stepNumber, recipient, status: "manual_review", error })
      .onConflictDoUpdate({ target: [outreachEmails.leadId, outreachEmails.stepNumber], set: { status: "manual_review", error },
        setWhere: sql`${outreachEmails.status} <> 'sent'` });
  }
  return held;
}

/* ------------------------------------------------------------------ Gmail */

async function recoverGmail(org: OrganizationRecovery, options: RecoveryOptions) {
  const list = await db.select().from(mailboxes).where(and(inOrg(mailboxes), eq(mailboxes.provider, "gmail")));
  if (!list.length) return;
  if (!await isPlatformConnected("google")) {
    org.errors.push(`Gmail: Google Workspace is not connected, so ${list.length} mailbox(es) could not be read`);
    return;
  }
  const listSent = options.deps?.listGmailSent ?? listSentSince;
  for (const mailbox of list) {
    org.gmail.mailboxes += 1;
    let listing: Awaited<ReturnType<typeof listSentSince>>;
    try {
      listing = await listSent(mailbox.emailAddress, options.since);
    } catch (error) {
      org.errors.push(`Gmail ${mailbox.emailAddress}: ${errorText(error)}`);
      continue;
    }
    if (listing.truncated) org.gmail.truncated += 1;
    for (const message of listing.messages) {
      org.gmail.read += 1;
      try {
        const recipient = message.to.length === 1 ? normalizeEmail(message.to[0]) : null;
        if (!message.sendId) {
          await untagged(org, message, options.apply);
          continue;
        }
        const placement = await place(message.sendId, recipient, "gmail", mailbox.id, message.id);
        if (placement.kind === "known") {
          org.gmail[await settleKnownGmail(placement.emailId, mailbox.id, message, options.apply) === "settled" ? "settled" : "alreadyKnown"] += 1;
        } else if (placement.kind === "lead") {
          const outcome = await recordLost(placement.leadId, mailbox.id, "gmail", { at: message.sentAt ?? new Date(), subject: message.subject, recipient: recipient!, gmail: message }, options.apply);
          org.gmail[outcome === "recorded" ? "recorded" : outcome === "known" ? "alreadyKnown" : "unmatched"] += 1;
        } else if (placement.kind === "ambiguous") {
          org.gmail.heldForReview += await holdForReview(placement.leadIds, mailbox.id, recipient!, options.apply);
        } else {
          org.gmail.unmatched += 1;
        }
      } catch (error) {
        org.errors.push(`Gmail ${mailbox.emailAddress} message ${message.id}: ${errorText(error)}`);
      }
    }
  }
}

/** Mail without our header to a known person: their automatic CRM follow-ups wait for a person. */
async function untagged(org: OrganizationRecovery, message: SentListing, apply: boolean) {
  org.gmail.untagged += 1;
  for (const address of message.to) {
    const email = normalizeEmail(address);
    if (!email) continue;
    const persons = await db.select({ id: people.id }).from(people).where(and(inOrg(people), sql`lower(${people.email}) = ${email}`));
    if (!persons.length) continue;
    const drafts = await db.select({ id: crmDrafts.id }).from(crmDrafts)
      .innerJoin(crmRecords, eq(crmRecords.id, crmDrafts.crmRecordId))
      .where(and(inOrg(crmRecords), inArray(crmRecords.personId, persons.map((p) => p.id)), isNotNull(crmDrafts.autoSendAt), eq(crmDrafts.status, "awaiting_review")));
    org.gmail.draftsHeld += drafts.length;
    if (apply && drafts.length) {
      await db.update(crmDrafts).set({ autoSendAt: null, updatedAt: new Date() }).where(inArray(crmDrafts.id, drafts.map((d) => d.id)));
    }
  }
}

/* ------------------------------------------------------------------ Emailit */

async function recoverEmailit(org: OrganizationRecovery, options: RecoveryOptions) {
  const list = await db.select().from(mailboxes).where(and(inOrg(mailboxes), eq(mailboxes.provider, "emailit")));
  for (const mailbox of list) {
    org.emailit.mailboxes += 1;
    let apiKey: string | undefined;
    try {
      apiKey = (await emailitConnection(mailbox.id)).apiKey;
    } catch (error) {
      org.errors.push(`Emailit ${mailbox.emailAddress}: ${errorText(error)}`);
      continue;
    }
    if (!apiKey) {
      org.errors.push(`Emailit ${mailbox.emailAddress}: no API key`);
      continue;
    }
    const recipients = await db.selectDistinct({ email: sql<string>`lower(${people.email})` }).from(outreachLeads)
      .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
      .innerJoin(people, eq(people.id, outreachLeads.personId))
      .where(and(inOrg(outreachCampaigns), eq(outreachCampaigns.emailitMailboxId, mailbox.id), inArray(outreachLeads.sequenceStatus, SENDING_LEAD_STATUSES), isNotNull(people.email)));
    const earliest = options.since.getTime() - EMAILIT_LOOKBACK_MS;
    for (const { email } of recipients) {
      org.emailit.recipients += 1;
      try {
        const query = new URLSearchParams({ type: "outbound", search: email, limit: "100" });
        const found = (await emailitJson(apiKey, `emails?${query}`, emailList)).data
          .filter((item) => typeof item.meta?.agentsdr_campaign_send_id === "string")
          .map((item) => ({ ...item, at: item.created_at ? new Date(item.created_at) : null }))
          .filter((item) => !item.at || item.at.getTime() >= earliest)
          .sort((a, b) => (a.at?.getTime() ?? 0) - (b.at?.getTime() ?? 0));
        for (const item of found) {
          org.emailit.found += 1;
          const sendId = String(item.meta!.agentsdr_campaign_send_id);
          const placement = await place(sendId, email, "emailit", mailbox.id, item.id);
          if (placement.kind === "known") {
            // Idempotent: settles an unsettled claim and re-applies bounces, complaints and unsubscribes.
            if (options.apply) await applyEmailitDelivery({ mailboxId: mailbox.id, emailId: item.id, status: `email.${item.status ?? "accepted"}`, campaignSendId: sendId });
            org.emailit.settled += 1;
          } else if (item.at && item.at.getTime() < options.since.getTime() - 2 * 60_000) {
            continue; // before the restore point and not ours to place
          } else if (placement.kind === "lead") {
            const outcome = await recordLost(placement.leadId, mailbox.id, "emailit", { at: item.at ?? new Date(), subject: null, recipient: email, emailitId: item.id }, options.apply);
            if (outcome === "recorded" && options.apply && item.status && item.status !== "accepted") {
              await applyEmailitDelivery({ mailboxId: mailbox.id, emailId: item.id, status: `email.${item.status}` });
            }
            org.emailit[outcome === "recorded" ? "recorded" : outcome === "known" ? "settled" : "unmatched"] += 1;
          } else {
            org.emailit.unmatched += 1;
          }
        }
      } catch (error) {
        org.errors.push(`Emailit ${mailbox.emailAddress} (a recipient): ${errorText(error)}`);
      }
    }
    try {
      if (options.apply) org.emailit.inbound += await recoverEmailitIncoming(mailbox.id);
    } catch (error) {
      org.errors.push(`Emailit ${mailbox.emailAddress} inbound: ${errorText(error)}`);
    }
  }
}

/* ------------------------------------------------------------------ Baserow */

const REASON_EVENT: Record<string, SuppressionEvent> = {
  Unsubscribed: "unsubscribe", Bounced: "hard_bounce", Complained: "complaint", "Do not contact": "do_not_contact",
};
const label = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? String((value as { value?: unknown }).value ?? "") : typeof value === "string" ? value : "");
const linkIds = (value: unknown) => (Array.isArray(value) ? value.map((v) => Number((v as { id?: unknown }).id)).filter(Number.isFinite) : []);

async function recoverBaserow(org: OrganizationRecovery, options: RecoveryOptions) {
  const [workspace] = await db.select().from(baserowWorkspaces).where(and(inOrg(baserowWorkspaces), eq(baserowWorkspaces.purpose, "leads_crm")));
  if (!workspace?.connectionId) return;
  const tables = await db.select().from(baserowTables).where(and(inOrg(baserowTables), eq(baserowTables.workspaceId, workspace.id), inArray(baserowTables.key, ["leads", "suppressions"])));
  const leadsTable = tables.find((t) => t.key === "leads")?.baserowTableId;
  const suppressionsTable = tables.find((t) => t.key === "suppressions")?.baserowTableId;
  if (!leadsTable && !suppressionsTable) return;
  org.baserow.workspaces += 1;
  try {
    const client = await baserowClientFor(workspace.connectionId, { fetch: options.deps?.baserowFetch, timeoutMs: 30_000 });
    const readAll = async (tableId: number) => {
      const rows: Record<string, unknown>[] = [];
      for (let page = 1; ; page++) {
        const batch = await client.rows(tableId, page, 200);
        rows.push(...batch.results);
        if (!batch.next) return rows;
      }
    };
    const leadRows = leadsTable ? await readAll(leadsTable) : [];
    const personOfRow = new Map<number, string>();
    const known = new Set((await db.select({ id: people.id }).from(people).where(inOrg(people))).map((p) => p.id));
    for (const row of leadRows) {
      const entity = typeof row["AgentSDR ID"] === "string" ? row["AgentSDR ID"] : null;
      if (entity && known.has(entity)) personOfRow.set(Number(row.id), entity);
    }
    const dnc = new Set((await db.select({ id: crmPersonContactPolicies.personId }).from(crmPersonContactPolicies)
      .innerJoin(people, eq(people.id, crmPersonContactPolicies.personId))
      .where(and(inOrg(people), eq(crmPersonContactPolicies.doNotContact, true)))).map((p) => p.id));
    const blocked = new Set((await db.select({ email: suppressionList.email }).from(suppressionList).where(inOrg(suppressionList))).map((s) => s.email.toLowerCase()));
    const actor = { type: "integration" as const, ref: "recovery" };

    for (const row of leadRows) {
      const personId = personOfRow.get(Number(row.id));
      if (!personId || dnc.has(personId)) continue;
      if (row["Do Not Contact"] !== true && label(row["Lead Status"]) !== "Do not contact") continue;
      if (options.apply) await suppress({ event: "do_not_contact", personId, note: "Do Not Contact read back from Baserow after a database restore", source: "baserow_recovery", actor });
      dnc.add(personId);
      org.baserow.doNotContactAdded += 1;
    }

    const suppressionRows = suppressionsTable ? await readAll(suppressionsTable) : [];
    for (const row of suppressionRows) {
      org.baserow.suppressionsRead += 1;
      if (label(row["Status"]) === "Cleared") continue;
      const email = normalizeEmail(typeof row["Email"] === "string" ? row["Email"] : null);
      const personId = linkIds(row["Lead"]).map((id) => personOfRow.get(id)).find(Boolean) ?? null;
      const person = label(row["Scope"]) === "Person";
      if (person ? (personId ? dnc.has(personId) : email && blocked.has(email)) : !email || blocked.has(email)) continue;
      if (!email && !personId) continue;
      const event = REASON_EVENT[label(row["Reason"])] ?? (person ? "manual_person" : "manual_address");
      if (options.apply) {
        await suppress({ event, email, personId, scope: event.startsWith("manual") ? (person ? "person" : "address") : undefined,
          note: "Suppression read back from Baserow after a database restore", source: "baserow_recovery", actor });
      }
      if (email) blocked.add(email);
      if (person && personId) dnc.add(personId);
      org.baserow.suppressionsAdded += 1;
    }
  } catch (error) {
    org.errors.push(`Baserow: ${errorText(error)}`);
  }
}

/**
 * When the restored database was last written: the newest activity it holds.
 * The default restore point when the operator does not know it exactly
 * (a little early is safe: more is read back, nothing is lost).
 */
export async function estimateRestorePoint(): Promise<Date | null> {
  const result = await db.execute<{ at: string | null }>(sql`
    select greatest(
      (select max(created_at) from outreach_emails),
      (select max(sent_at) from outreach_emails),
      (select max(created_at) from audit_events),
      (select max(created_at) from crm_conversation_messages),
      (select max(updated_at) from people)
    )::text as at`);
  const at = result[0]?.at;
  return at ? new Date(at) : null;
}

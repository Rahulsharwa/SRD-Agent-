import { hasPublicHttpsOrigin } from "./intelligence/policy";
import { draftForCampaignSend, draftStillCurrent, markDraftSent, personalizationContext } from "./intelligence/personalization";
import type { OutreachHoldReason } from "./schema";
import { v2ThreadComplete } from "./v2/thread";
import { renderEmailHtml } from "@/lib/initial-outreach/content";
import { isV2Campaign } from "./v2/version";
import { renderV2EmailHtml } from "./v2/html";
import { syncCampaignLeadToBaserow } from "./intelligence/crmSync";
import { enrollmentHasPendingMeeting } from "@/lib/scheduling/outreach";
import { randomUUID } from "node:crypto";
import { EmailitProvider } from "./provider";
import { isEmailitCampaignSendCurrent, recordEmailitCampaignOutbound } from "./emailit/history";
import { permittedEmailitRecipient, sequenceApproval } from "./emailit/campaign";
/**
 * Send scheduler — Phase 2 of AgentSDR-app's two-phase send model, ported
 * from send-mails.ts's processAllMailBoxQueue() line-for-line. Each tick
 * drains at most one queued lead per connected mailbox with spare capacity
 * from outreach_mailbox_queue (the Postgres equivalent of AgentSDR-app's
 * per-mailbox Redis list), gated by the same throttle (mailbox.nextEmailTime)
 * and working-hours checks. The queue itself is built once a day by
 * buildMailboxQueues() (see buildQueue.ts) — this function does NOT pick
 * leads on its own; if the queue is empty for a mailbox, nothing sends from
 * it until the next daily build. Meant to be invoked repeatedly by an
 * external cron via /api/outreach/tick.
 */
import { and, asc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { initialEmails } from "@/lib/initial-outreach/schema";
import { initialCampaignClaimStatuses, lockInitialCampaignRecipient } from "./initialCampaignClaim";
import { companies, people } from "@/lib/leads/schema";
import { personVariables } from "@/lib/leads/variables";
import { mailboxes, outreachLeads, outreachEmails, outreachCampaigns, outreachMailboxQueue } from "./schema";
import type { SequenceStep } from "./schema";
import { sendEmail } from "./gmail";
import { isPlatformConnected } from "@/lib/platform/credentials";
import { isSuppressed } from "./suppression";
import { suppressionFreshness } from "@/lib/suppression/freshness.server";
import { isWithinWorkingHours } from "./workingHours";
import { channelRules } from "@/lib/channels/rules.server";
import { pickInRange } from "@/lib/channels/rules";
import { appendUnsubscribeFooter, fillTemplate, renderEmail, unsubscribeFooterHtml, unsubscribePostUrl, unsubscribeUrl as unsubscribePageUrl } from "./render";
import { isMigrationControlPaused } from "@/lib/migration/controls";
import { isEmailDoNotContact, isPersonDoNotContact } from "@/lib/crm/policies";
import { mailboxHasAutoFollowUpWaiting } from "@/lib/crm/autoFollowUps";
import { inOrg, currentOrganizationId, runInOrganization } from "@/lib/tenancy/scope";
import { leadsInOrg } from "./orgScope";
import { advanceLeadAfterSend, earliestFollowUpAt, failLead } from "./leadProgress";
import { classifySendError, EmailSendError, MAILBOX_FAILURE_BACKOFF_MS, MAX_SEND_ATTEMPTS } from "./sendErrors";
import { providerAccountId, UNSETTLED_EMAIL_STATUSES } from "./sendAttempts";
import { beginSendAttempt, finishSendAttempt, SendFencedError } from "./sendAttempts.server";

/** When this mailbox may send again: a random gap from the organization's sending rules. */
async function randomNextSendDelay(): Promise<Date> {
  const { sendGapMinutes } = await channelRules("email");
  return new Date(Date.now() + pickInRange(sendGapMinutes) * 60 * 1000);
}

type TickResult = {
  mailboxesWithQueue: number;
  sent: number;
  skippedSuppressed: number;
  skippedThrottle: number;
  skippedOutsideHours: number;
  skippedAlreadyClaimed: number;
  failed: number;
};

/**
 * Drains one queued lead per connected mailbox that currently has a
 * non-empty queue — mirrors processAllMailBoxQueue()'s per-mailbox loop
 * exactly: for each mailbox with a queued send, check the throttle gate
 * (mailbox.nextEmailTime), check working hours, pop the front of that
 * mailbox's queue (lowest `position`), send, and set the next throttle time.
 * Does NOT pick leads itself — that's buildMailboxQueues()'s job, run once
 * daily. If a mailbox's queue is empty, this is a no-op for it until the
 * next daily build.
 */
type SendFunction = typeof sendEmail;

export async function runSchedulerTick(options: { send?: SendFunction; now?: Date } = {}): Promise<TickResult> {
  const result: TickResult = {
    mailboxesWithQueue: 0,
    sent: 0,
    skippedSuppressed: 0,
    skippedThrottle: 0,
    skippedOutsideHours: 0,
    skippedAlreadyClaimed: 0,
    failed: 0,
  };
  if (isMigrationControlPaused("emailOutbound")) {
    console.warn("[outreach/scheduler] Email outbound is paused; tick skipped");
    return result;
  }
  const now = options.now ?? new Date();
  const send = options.send ?? sendEmail;

  // One global loop, one scope per organization: the queue rows are grouped by
  // the organization their mailbox belongs to, and each organization's portion
  // runs in its own scope so the Google check and every query below act for
  // that organization only.
  const queuedOrganizations = await db
    .selectDistinct({ organizationId: mailboxes.organizationId })
    .from(outreachMailboxQueue)
    .innerJoin(mailboxes, eq(outreachMailboxQueue.mailboxId, mailboxes.id));
  // Tenant fairness: a random order each tick, so no organization is always last.
  for (const { organizationId } of shuffled(queuedOrganizations)) {
    try {
      await runInOrganization(organizationId, () => tickOrganization(result, now, send, Boolean(options.send)));
    } catch (err) {
      console.error(`[outreach/scheduler] organization ${organizationId} tick failed:`, err);
      result.failed += 1;
    }
  }
  return result;
}

async function tickOrganization(result: TickResult, now: Date, send: SendFunction, injectedSender: boolean) {
  // An injected sender (tests) bypasses Gmail entirely, so only the real one needs credentials.
  // Google is connected per organization: one without it is skipped, not the whole tick.
  const googleReady = injectedSender || await isPlatformConnected("google");

  const queuedMailboxIds = await db
    .selectDistinct({ mailboxId: outreachMailboxQueue.mailboxId })
    .from(outreachMailboxQueue)
    .innerJoin(mailboxes, eq(outreachMailboxQueue.mailboxId, mailboxes.id))
    .where(inOrg(mailboxes));
  if (queuedMailboxIds.length === 0) return;
  result.mailboxesWithQueue += queuedMailboxIds.length;

  const campaignById = new Map(
    (await db.select().from(outreachCampaigns).where(inOrg(outreachCampaigns))).map((c) => [c.id, c]),
  );
  // Tenant fairness: at most this many sends for one organization per tick.
  const { sendsPerTick, followUpMinGapHours, minSendGapSeconds } = await channelRules("email");
  const sentBefore = result.sent;

  for (const { mailboxId } of queuedMailboxIds) {
    if (result.sent - sentBefore >= sendsPerTick) break;
    const [mailbox] = await db.select().from(mailboxes).where(and(inOrg(mailboxes), eq(mailboxes.id, mailboxId))).limit(1);
    if (!mailbox || mailbox.status !== "connected" || (mailbox.provider === "gmail" && !googleReady)) continue;

    if (mailbox.nextEmailTime && mailbox.nextEmailTime > now) {
      result.skippedThrottle += 1;
      continue;
    }
    if (!isWithinWorkingHours(mailbox.workingHours, now)) {
      result.skippedOutsideHours += 1;
      continue;
    }
    // Automatic CRM follow-ups share the mailbox's day: they count toward its
    // limit, which the queue (built once a day) cannot know about.
    if (mailbox.todayEmailsSent >= mailbox.dailySendLimit) {
      result.skippedThrottle += 1;
      continue;
    }
    // A lead who replied and is owed a follow-up goes before a cold email:
    // leave this turn to the follow-up sender (src/lib/crm/autoFollowUps.ts).
    if (mailbox.provider === "gmail" && await mailboxHasAutoFollowUpWaiting(mailbox.emailAddress, now)) {
      result.skippedThrottle += 1;
      continue;
    }
    // Take the mailbox's turn atomically (the same claim the CRM follow-up sender
    // makes): one send at a time per mailbox, across campaigns and instances, and
    // never two closer than the minimum gap. A turn that sends nothing is handed back.
    const turnUntil = new Date(now.getTime() + minSendGapSeconds * 1000);
    const [turn] = await db.update(mailboxes)
      .set({ nextEmailTime: turnUntil })
      .where(and(inOrg(mailboxes), eq(mailboxes.id, mailbox.id),
        or(isNull(mailboxes.nextEmailTime), lte(mailboxes.nextEmailTime, now))))
      .returning({ id: mailboxes.id });
    if (!turn) {
      result.skippedThrottle += 1;
      continue;
    }

    try {
      await sendFromQueue(mailbox);
    } finally {
      // Nothing went out (the send path sets its own gap when it does): hand the turn back.
      await db.update(mailboxes).set({ nextEmailTime: mailbox.nextEmailTime })
        .where(and(inOrg(mailboxes), eq(mailboxes.id, mailbox.id), eq(mailboxes.nextEmailTime, turnUntil)));
    }
  }

  /** One queued lead for this mailbox, sent if it is still due and eligible. */
  async function sendFromQueue(mailbox: typeof mailboxes.$inferSelect) {
    const mailboxId = mailbox.id;
    // Claim and remove one row atomically. SELECT-then-DELETE allowed two
    // scheduler instances to read and send the same recipient.
    const claimed = await db.execute<typeof outreachMailboxQueue.$inferSelect>(sql`
      delete from outreach_mailbox_queue
      where id = (
        select q.id
        from outreach_mailbox_queue q
        join outreach_leads l on l.id = q.lead_id
        join outreach_campaigns c on c.id = l.campaign_id
        where q.mailbox_id = ${mailboxId} and c.status = 'active'
          and c.organization_id = ${currentOrganizationId()}
        order by q.position asc
        for update of q skip locked
        limit 1
      )
      returning id, mailbox_id as "mailboxId", lead_id as "leadId", position,
                created_at as "createdAt"
    `);
    const queued = claimed[0];
    if (!queued) return;

    const [row] = await db
      .select({ lead: outreachLeads, person: people, company: companies })
      .from(outreachLeads)
      .innerJoin(people, eq(outreachLeads.personId, people.id))
      .leftJoin(companies, eq(people.companyId, companies.id))
      .where(and(leadsInOrg(), inOrg(people), eq(outreachLeads.id, queued.leadId)))
      .limit(1);
    if (!row?.person.email) return;
    const lead = { ...row.lead, email: row.person.email, variables: personVariables(row.person, row.company) };
    if (!["pending", "initial_sent", "in_follow_up"].includes(lead.sequenceStatus)) return;
    // Queued while due, but its next step is not due any more: a send that
    // finished while a rebuild read the lead, or a sequence put back for
    // later. It waits for its own time instead of going out a step early.
    const campaign = campaignById.get(lead.campaignId);
    if (!campaign || campaign.status !== "active") return;
    if (lead.nextSendAt && lead.nextSendAt > now) {
      if (lead.sequenceStatus !== "pending" && !isV2Campaign(campaign)) return;
      if (isV2Campaign(campaign)) {
        // Queued ahead of its planned time (buildQueue's look-ahead): back to the end of this mailbox's queue.
        await requeueLater(mailboxId, lead.id);
        return;
      }
    }

    // The minimum gap between campaign emails to one person (a Sending rule), checked again here
    // against what was actually sent, so a lead planned before the rule (or with a 0-day wait) waits.
    if (lead.currentStep >= 1) {
      const earliest = await followUpNotBefore(lead.id, followUpMinGapHours);
      if (earliest && earliest > now) {
        await db.update(outreachLeads).set({ nextSendAt: earliest, updatedAt: now })
          .where(and(leadsInOrg(), eq(outreachLeads.id, lead.id), eq(outreachLeads.currentStep, lead.currentStep)));
        if (isV2Campaign(campaign)) await requeueLater(mailboxId, lead.id);
        return;
      }
    }

    await sendNextStep(lead, campaign, mailbox, now, result, send);
  }
}

/** When this lead's next campaign email may go out: its last sent one plus the minimum gap. */
async function followUpNotBefore(leadId: string, minGapHours: number): Promise<Date | null> {
  const [last] = await db.select({ at: sql<Date | null>`max(${outreachEmails.sentAt})` }).from(outreachEmails)
    .where(and(eq(outreachEmails.leadId, leadId), eq(outreachEmails.status, "sent")));
  return last?.at ? earliestFollowUpAt(new Date(last.at), minGapHours) : null;
}

/** Puts a lead back at the end of a mailbox's queue (only ever one row per lead and mailbox). */
async function requeueLater(mailboxId: string, leadId: string) {
  await db.execute(sql`
    insert into outreach_mailbox_queue (mailbox_id, lead_id, position)
    select ${mailboxId}, ${leadId}, coalesce(max(position), -1) + 1 from outreach_mailbox_queue where mailbox_id = ${mailboxId}
    on conflict do nothing`);
}

async function sendNextStep(
  lead: typeof outreachLeads.$inferSelect & { email: string; variables: Record<string, string> },
  campaign: typeof outreachCampaigns.$inferSelect,
  mailbox: typeof mailboxes.$inferSelect,
  now: Date,
  result: TickResult,
  send: SendFunction,
) {
  // Re-read at the last possible point. A campaign can be paused after the
  // daily queue was built or while this worker was processing another inbox.
  const [currentCampaign] = await db
    .select()
    .from(outreachCampaigns)
    .where(and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, campaign.id)))
    .limit(1);
  if (currentCampaign?.status !== "active") return;
  const emailit = mailbox.provider === "emailit";
  if (emailit !== Boolean(currentCampaign.emailitMailboxId)) return;
  if (emailit && (currentCampaign.emailitMailboxId !== mailbox.id || currentCampaign.emailitApproval !== sequenceApproval(currentCampaign)
    || !permittedEmailitRecipient(lead.emailitConsent, lead.email))) return;
  campaign = currentCampaign;
  const step: SequenceStep | undefined = campaign.sequence[lead.currentStep];
  if (!step) {
    await db
      .update(outreachLeads)
      .set({ sequenceStatus: "sequence_completed", updatedAt: now })
      .where(and(leadsInOrg(), eq(outreachLeads.id, lead.id)));
    return;
  }

  // Baserow suppressions not reconciled recently: wait, leave the lead as it is
  // (plan §5.1; a no-op until the Baserow sync records reconciliations).
  if ((await suppressionFreshness(now)).pause) return;

  if (await isSuppressed(lead.email)) {
    await db
      .update(outreachLeads)
      .set({ sequenceStatus: "suppressed", updatedAt: now })
      .where(and(leadsInOrg(), eq(outreachLeads.id, lead.id)));
    result.skippedSuppressed += 1;
    return;
  }

  // Oldest-first — matches AgentSDR-app's send-mails.ts semantics exactly:
  // a step with its own subject sends as a fresh, unthreaded message; only
  // a blank subject inherits the last-subjected prior send's subject and
  // threads (In-Reply-To + full References chain) off it.
  const pastSentEmails = await db
    .select()
    .from(outreachEmails)
    .where(and(eq(outreachEmails.leadId, lead.id), eq(outreachEmails.status, "sent")))
    .orderBy(asc(outreachEmails.sentAt));

  const v2 = isV2Campaign(campaign);
  if (v2 && lead.currentStep > 0 && !v2ThreadComplete(pastSentEmails, lead.currentStep)) {
    // F05: a V2 follow-up replies on the first email's thread ("Re:" + In-Reply-To). Without every
    // earlier send and its message id that reply would be fake: a person looks first, nothing is written.
    await db.update(outreachLeads).set({ holdReason: "needs_review" })
      .where(and(leadsInOrg(), eq(outreachLeads.id, lead.id), sql`${outreachLeads.holdReason} is distinct from 'needs_review'`));
    return;
  }
  let personalized: Awaited<ReturnType<typeof draftForCampaignSend>>["draft"] = null;
  if (campaign.intelligence) {
    // An AI campaign sends only the lead's own current draft. Anything else
    // holds the lead with a reason the builder shows (ADR-005): never a template.
    const hold = async (reason: OutreachHoldReason | null) => {
      if (reason) await db.update(outreachLeads).set({ holdReason: reason })
        .where(and(leadsInOrg(), eq(outreachLeads.id, lead.id), sql`${outreachLeads.holdReason} is distinct from ${reason}`));
    };
    if (!permittedEmailitRecipient(lead.emailitConsent, lead.email)) { await hold("not_eligible"); return; }
    try {
      const prepared = await draftForCampaignSend(await personalizationContext(campaign.id, lead.id, step.stepNumber));
      if (prepared.waitUntil) {
        // V2: not due yet. Parked until its planned time, never sent early or in a burst.
        await db.update(outreachLeads).set({ nextSendAt: prepared.waitUntil, holdReason: null }).where(and(leadsInOrg(), eq(outreachLeads.id, lead.id)));
        if (prepared.waitUntil.getTime() - now.getTime() < 24 * 3_600_000) await requeueLater(mailbox.id, lead.id);
        return;
      }
      if (!prepared.draft) { await hold(prepared.hold); return; }
      personalized = prepared.draft;
    } catch {
      console.warn("[outreach/scheduler] Personalized draft could not be prepared", { campaignId: campaign.id, leadId: lead.id, step: step.stepNumber });
      await hold("not_eligible");
      return;
    }
  }
  let subject = personalized?.subject ?? fillTemplate(step.subject, lead.variables);
  let inReplyTo: string | undefined;
  let references: string[] | undefined;
  let gmailThreadId: string | undefined;

  const v2History = v2 ? pastSentEmails.filter((email) => email.stepNumber >= 1) : [];
  if (v2 && personalized && lead.currentStep > 0 && v2History.length) {
    // V2 follow-ups are replies on the first touch's thread ("Re: <original subject>", checked by the validator).
    const sentIds = v2History.map((email) => email.messageId).filter((id): id is string => Boolean(id));
    inReplyTo = sentIds.at(-1);
    references = sentIds;
    gmailThreadId = v2History[0]!.threadId ?? undefined;
  } else if (lead.replyThread && !personalized) {
    // Every step is a reply on an existing thread of this mailbox (a
    // referral on the referrer's thread): its subject and thread id, replying
    // to our previous step, or to the thread's newest message for the first.
    const sentIds = pastSentEmails.map((email) => email.messageId).filter((id): id is string => Boolean(id));
    subject = lead.replyThread.subject;
    gmailThreadId = lead.replyThread.threadId;
    inReplyTo = sentIds.at(-1) ?? lead.replyThread.inReplyTo ?? undefined;
    references = [...new Set([...lead.replyThread.references, ...sentIds])];
  } else if (!subject.trim()) {
    for (let i = pastSentEmails.length - 1; i >= 0; i--) {
      if (pastSentEmails[i].subject?.trim()) {
        inReplyTo = pastSentEmails[i].messageId ?? undefined;
        references = pastSentEmails.map((e) => e.messageId ?? "").filter(Boolean);
        gmailThreadId = pastSentEmails[i].threadId ?? undefined;
        // "Re:" matches what a human reply looks like, and this genuinely is
        // one — step 1 really was delivered and the In-Reply-To/References
        // headers below back it up. Only faking "Re:" on a FIRST contact is a
        // spam signal. Guard against stacking "Re: Re:" on later steps.
        const priorSubject = pastSentEmails[i].subject!;
        subject = /^re:\s/i.test(priorSubject) ? priorSubject : `Re: ${priorSubject}`;
        break;
      }
    }
  }

  // Body goes through the shared renderer so the preview and the real send can
  // never drift — composing the steps here by hand is exactly how the HTML
  // footer ended up correct in preview but stale in sends.
  const unsubscribeUrl = unsubscribePostUrl(lead.email);
  if (personalized && !hasPublicHttpsOrigin(unsubscribeUrl)) return;
  // V2: Body_Text is canonical; Emailit gets the package's nested-table HTML rendered from it (never the model's).
  const { body, html } = personalized ? {
    body: appendUnsubscribeFooter(personalized.body, lead.email),
    html: v2 && emailit ? renderV2EmailHtml(personalized.body) + unsubscribeFooterHtml(lead.email) : renderEmailHtml(personalized.body, unsubscribePageUrl(lead.email)),
  } : renderEmail(step, lead, mailbox.signatureHtml);

  // The unique (lead, step) index is the durable provider-call claim. If a
  // worker crashes after Gmail accepts the message but before local state is
  // advanced, a later queue rebuild must not call Gmail for the same step:
  // the row stays `scheduled` and sendReconcile.ts settles it from Sent.
  let route = lead.emailitRoute;
  if (emailit && !route) {
    const [routed] = await db.update(outreachLeads).set({ mailboxId: mailbox.id, emailitRoute: sql`coalesce(${outreachLeads.emailitRoute}, ${randomUUID()}::uuid)` })
      .where(and(leadsInOrg(), eq(outreachLeads.id, lead.id))).returning({ route: outreachLeads.emailitRoute });
    route = routed?.route ?? null;
    if (!route) return;
  }
  const claim = { mailboxId: mailbox.id, subject, body, bodyHtml: emailit || (personalized && !v2) ? html : undefined, inReplyTo, references,
    // What this send is built from (plan §3.4).
    strategyRevision: personalized?.strategyRevision ?? null, draftId: personalized?.id ?? null, recipient: lead.email.trim().toLowerCase() };
  const emailRow = await db.transaction(async (tx) => {
    if (lead.currentStep === 0) {
      await lockInitialCampaignRecipient(tx, campaign.id, lead.email);
      const [composerSend] = await tx.select({ id: initialEmails.id }).from(initialEmails).where(and(
        inOrg(initialEmails), eq(initialEmails.campaignId, campaign.id), eq(initialEmails.recipient, lead.email.trim().toLowerCase()),
        inArray(initialEmails.status, initialCampaignClaimStatuses),
      )).limit(1);
      if (composerSend) return undefined;
    }
    let [emailRow] = await tx
      .insert(outreachEmails)
      .values({ leadId: lead.id, stepNumber: step.stepNumber, status: "scheduled", ...claim })
      .onConflictDoNothing({ target: [outreachEmails.leadId, outreachEmails.stepNumber] })
      .returning();
    if (!emailRow) {
      // An earlier attempt that certainly never reached Gmail may be retaken,
      // atomically, while it has attempts left.
      [emailRow] = await tx
        .update(outreachEmails)
        .set({ ...claim, status: "scheduled", error: null, attempts: sql`${outreachEmails.attempts} + 1`, createdAt: now,
          // A new lease: a worker still holding the old one can no longer finish this send (plan §3.5).
          leaseVersion: sql`${outreachEmails.leaseVersion} + 1` })
        .where(and(
          eq(outreachEmails.leadId, lead.id),
          eq(outreachEmails.stepNumber, step.stepNumber),
          eq(outreachEmails.status, "failed"),
          lt(outreachEmails.attempts, MAX_SEND_ATTEMPTS),
        ))
        .returning();
    }
    // A first send fixes the revision the lead runs on from here (plan §3.4).
    if (emailRow && personalized && lead.currentStep === 0) {
      await tx.update(outreachLeads).set({ campaignRevision: personalized.strategyRevision }).where(and(leadsInOrg(), eq(outreachLeads.id, lead.id)));
    }
    return emailRow;
  });
  if (!emailRow) {
    result.skippedAlreadyClaimed += 1;
    return;
  }

  // Re-check Person-global DNC after claiming and immediately before Gmail.
  // This closes the race where DNC is set while a queued send is being built.
  if (await isPersonDoNotContact(db, lead.personId)) {
    await db.update(outreachEmails).set({
      status: "failed",
      error: "Blocked by Person-global Do Not Contact policy before provider submission",
    }).where(eq(outreachEmails.id, emailRow.id));
    await db.update(outreachLeads).set({
      sequenceStatus: "suppressed",
      nextSendAt: null,
      updatedAt: now,
    }).where(and(leadsInOrg(), eq(outreachLeads.id, lead.id)));
    result.skippedSuppressed += 1;
    return;
  }

  // People copied or blind-copied on every step (a referral's referrer):
  // never the lead or this mailbox, never twice, and never anyone suppressed
  // or Do Not Contact.
  const taken = new Set([lead.email.toLowerCase(), mailbox.emailAddress.toLowerCase()]);
  const copies = async (addresses: readonly string[] | null) => {
    const kept: string[] = [];
    for (const address of addresses ?? []) {
      const email = address.trim().toLowerCase();
      if (!email || taken.has(email)) continue;
      taken.add(email);
      if (await isSuppressed(email) || await isEmailDoNotContact(db, email)) continue;
      kept.push(email);
    }
    return kept;
  };
  const cc = await copies(lead.ccEmails);
  const bcc = await copies(lead.bccEmails);

  let sendResult: Awaited<ReturnType<SendFunction>> & { providerStatus?: string };
  let attempt: { id: string } | null = null;
  const [fresh] = await db.select({ sequenceStatus: outreachLeads.sequenceStatus, currentStep: outreachLeads.currentStep, meetingPending: enrollmentHasPendingMeeting(outreachLeads.id),
    email: people.email, consent: outreachLeads.emailitConsent, active: eq(outreachCampaigns.status, "active"),
    personalizedCurrent: personalized && campaign.intelligence
      ? draftStillCurrent(personalized.id, step.stepNumber, personalized.strategyRevision, campaign.intelligence.mode === "manual")
      : sql<boolean>`${outreachCampaigns.intelligence} is null`,
  })
    .from(outreachLeads).innerJoin(people, and(inOrg(people), eq(people.id, outreachLeads.personId)))
    .innerJoin(outreachCampaigns, and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, outreachLeads.campaignId)))
    .where(and(leadsInOrg(), eq(outreachLeads.id, lead.id)));
  if (!fresh || !fresh.active || !fresh.personalizedCurrent || fresh.email !== lead.email
    || (personalized && !permittedEmailitRecipient(fresh.consent, lead.email)) || fresh.meetingPending || fresh.currentStep !== lead.currentStep || !["pending", "initial_sent", "in_follow_up"].includes(fresh.sequenceStatus)
    || await isSuppressed(lead.email) || (emailit && !await isEmailitCampaignSendCurrent(lead.id, mailbox.id, lead.email, sequenceApproval(campaign)))) {
    await db.update(outreachEmails).set({ status: "failed", error: "Enrollment or send permission changed before submission." }).where(eq(outreachEmails.id, emailRow.id));
    return;
  }
  try {
    const input = {
      from: mailbox.emailAddress,
      fromName: mailbox.displayName,
      to: [lead.email],
      ...(!emailit && cc.length ? { cc } : {}),
      ...(!emailit && bcc.length ? { bcc } : {}),
      subject,
      text: body,
      // Without an explicit html part gmail.ts falls back to `html ?? text`,
      // which ships the plain-text body as HTML — collapsing line breaks and
      // leaving every URL unclickable.
      html,
      inReplyTo,
      references,
      threadId: gmailThreadId,
      unsubscribeUrl,
      sendId: emailRow.id,
    };
    // Written before the call (plan §3.5): who, through which account, exactly what, and until when a replay is safe.
    attempt = await beginSendAttempt({
      emailId: emailRow.id, leaseVersion: emailRow.leaseVersion, provider: emailit ? "emailit" : "gmail",
      providerAccountId: emailit ? await EmailitProvider.accountId(mailbox.id) : providerAccountId("gmail", mailbox.id),
      // Exactly what the claim row keeps, so an Emailit replay can prove it sends the same bytes (no thread id: Emailit has none).
      payload: { from: mailbox.emailAddress, to: input.to, cc: input.cc, bcc: input.bcc, subject, text: body, html, inReplyTo, references, threadId: emailit ? null : gmailThreadId },
    });
    if (emailit) {
      if (!route) throw new EmailSendError("prepare", new Error("The Emailit reply route is unavailable."));
      sendResult = await EmailitProvider.sendEmail(mailbox.id, route, input);
    } else {
      sendResult = await send(input);
    }
  } catch (err) {
    if (err instanceof SendFencedError) {
      result.skippedAlreadyClaimed += 1;
      return;
    }
    await recordSendFailure(err, emailRow, lead, mailbox, now, attempt);
    result.failed += 1;
    return;
  }
  if (attempt) await finishSendAttempt(attempt.id, "accepted", { providerStatus: sendResult.providerStatus ?? "accepted", providerMessageId: sendResult.id });

  // The message is out. A failure from here leaves the row `scheduled`, which
  // the reconciler finds in Sent and settles; it is never marked failed.
  // Fenced: only the lease that made the call finishes it (plan §3.5).
  const [completed] = await db
    .update(outreachEmails)
    .set({
      status: "sent",
      sentAt: now,
      error: null,
      gmailMessageId: emailit ? null : sendResult.id,
      ...(emailit ? { emailitMessageId: sendResult.id, emailitStatus: sql`coalesce(${outreachEmails.emailitStatus}, ${sendResult.providerStatus ?? "accepted"})` } : {}),
      messageId: emailit ? sql`coalesce(${outreachEmails.messageId}, ${sendResult.messageId})` : sendResult.messageId,
      threadId: emailit ? `emailit:${lead.id}` : sendResult.threadId,
    })
    .where(and(eq(outreachEmails.id, emailRow.id), eq(outreachEmails.leaseVersion, emailRow.leaseVersion),
      inArray(outreachEmails.status, [...UNSETTLED_EMAIL_STATUSES])))
    .returning({ id: outreachEmails.id });
  if (!completed) {
    console.warn("[outreach/scheduler] send finished after its claim was settled elsewhere", { emailId: emailRow.id });
    return;
  }

  if (personalized) {
    await markDraftSent(personalized.id, emailRow.id);
    await db.update(outreachLeads).set({ holdReason: null }).where(and(leadsInOrg(), eq(outreachLeads.id, lead.id)));
  }
  await advanceLeadAfterSend(lead, campaign.sequence, mailbox.id, now);
  if (emailit && sendResult.id) await recordEmailitCampaignOutbound({
    leadId: lead.id, campaignId: campaign.id, recipient: lead.email, from: mailbox.emailAddress, id: sendResult.id,
    messageId: sendResult.messageId, subject, body, html, date: now,
  });

  // In SQL: a CRM follow-up sent from this mailbox meanwhile counts too.
  await db
    .update(mailboxes)
    .set({ todayEmailsSent: sql`${mailboxes.todayEmailsSent} + 1`, nextEmailTime: await randomNextSendDelay() })
    .where(and(inOrg(mailboxes), eq(mailboxes.id, mailbox.id)));

  result.sent += 1;
  if (campaign.intelligence) await syncCampaignLeadToBaserow(campaign.id, lead.id).catch(() => undefined);
}

/**
 * What a failed send does to the claim, the lead and the mailbox, by what the
 * failure means (sendErrors.ts). No path leaves the lead stuck: it is retried,
 * settled by the reconciler, or failed.
 */
async function recordSendFailure(
  err: unknown,
  emailRow: typeof outreachEmails.$inferSelect,
  lead: { id: string; currentStep: number },
  mailbox: typeof mailboxes.$inferSelect,
  now: Date,
  attempt: { id: string } | null,
) {
  const failure = classifySendError(err);
  if (attempt) await finishSendAttempt(attempt.id, failure.kind === "uncertain" ? "uncertain" : "rejected", { error: failure.message });
  console.error(`[outreach/scheduler] send from ${mailbox.emailAddress} failed (${failure.kind}, attempt ${emailRow.attempts}): ${failure.message}`);

  if (failure.kind === "uncertain") {
    // The provider may have it: `uncertain` holds the claim, and the reconciler
    // settles it (Gmail's Sent folder; Emailit's history, then a replay of the
    // frozen payload with the same key) before anything is sent again.
    await db.update(outreachEmails)
      .set({ status: "uncertain", error: `Delivery uncertain, reconciling: ${failure.message}` })
      .where(and(eq(outreachEmails.id, emailRow.id), eq(outreachEmails.leaseVersion, emailRow.leaseVersion), eq(outreachEmails.status, "scheduled")));
    await db.update(mailboxes)
      .set({ nextEmailTime: await randomNextSendDelay() })
      .where(and(inOrg(mailboxes), eq(mailboxes.id, mailbox.id)));
    return;
  }

  if (failure.kind === "mailbox") {
    // The mailbox cannot send at all: not the lead's attempt. The lead waits
    // for the next queue build; the mailbox rests and says why.
    await db.update(outreachEmails)
      .set({ status: "failed", error: failure.message, attempts: sql`greatest(${outreachEmails.attempts} - 1, 0)` })
      .where(eq(outreachEmails.id, emailRow.id));
    await db.update(mailboxes)
      .set({ lastError: `send failed: ${failure.message}`, nextEmailTime: new Date(now.getTime() + MAILBOX_FAILURE_BACKOFF_MS) })
      .where(and(inOrg(mailboxes), eq(mailboxes.id, mailbox.id)));
    return;
  }

  // Certainly not sent: try again later, up to MAX_SEND_ATTEMPTS.
  const exhausted = emailRow.attempts >= MAX_SEND_ATTEMPTS;
  await db.update(outreachEmails)
    .set({ status: "failed", error: exhausted ? `${failure.message} (gave up after ${emailRow.attempts} attempts)` : failure.message })
    .where(eq(outreachEmails.id, emailRow.id));
  if (exhausted) {
    await failLead(lead.id, lead.currentStep);
  } else {
    // Back of this mailbox's queue for today; the next daily build would pick
    // it up anyway.
    await db.execute(sql`
      insert into outreach_mailbox_queue (mailbox_id, lead_id, position)
      select ${mailbox.id}, ${lead.id}, coalesce(max(position), -1) + 1
      from outreach_mailbox_queue where mailbox_id = ${mailbox.id}
      on conflict (lead_id) do nothing
    `);
  }
  await db.update(mailboxes)
    .set({ nextEmailTime: await randomNextSendDelay() })
    .where(and(inOrg(mailboxes), eq(mailboxes.id, mailbox.id)));
}

/** Fisher–Yates; a copy, so the caller's array keeps its order. */
function shuffled<T>(items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}


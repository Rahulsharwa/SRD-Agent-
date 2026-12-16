/**
 * End-to-end check of a referral sent through the Referral campaign on the
 * referrer's own thread (src/lib/crm/referrals.ts):
 *
 *   Priya replies on our email thread naming Rahul → a person ticks "same
 *   mailbox, same thread, Cc Priya" and approves → Rahul joins the Urgent
 *   Referral campaign (same day, ahead of older campaigns) and Priya's own
 *   "share the contact" follow-ups end → every step goes out on its own from
 *   the same mailbox, as replies on Priya's Gmail thread, with Priya in Cc →
 *   Rahul replies on the thread → it lands on
 *   Rahul's own record (same thread, a conversation of his own) with the
 *   campaign's emails beside it, and stops his campaign and LinkedIn; Priya
 *   writing again on the thread stays on her record. Bcc works like Cc.
 *
 * Also: options the referral does not allow are refused; "same mailbox" alone
 * pins without threading; the box offers only what is possible.
 *
 *   DATABASE_URL=postgres://postgres@127.0.0.1:55432/agentsdr_e2e DATABASE_SSL=disable \
 *     bun run --conditions=react-server scripts/e2e/referral-campaign-thread.ts
 *
 * Real library code on a disposable database (bun run db:setup); the AI,
 * Gmail and Unipile are fakes. Refuses to run unless DATABASE_URL is local.
 */
import assert from "node:assert/strict";
import { and, asc, eq, sql } from "drizzle-orm";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}
for (const name of ["PAUSE_EMAIL_OUTBOUND", "PAUSE_LINKEDIN_OUTBOUND", "PAUSE_WHATSAPP_OUTBOUND", "PAUSE_CRM_AUTOSEND", "PEOPLE_MIGRATION_MODE", "OUTREACH_SAME_DAY_REFRESH"]) process.env[name] = "false";
const env = process.env as Record<string, string | undefined>;
const ORIGINAL_NODE_ENV = env.NODE_ENV;

const { db } = await import("@/lib/db");
const { organizations } = await import("@/lib/auth/schema");
const { people } = await import("@/lib/leads/schema");
const { upsertPerson, withLeadTransaction } = await import("@/lib/leads/records");
const { gridProviders, gridProviderCredentials } = await import("@/lib/grid/schema");
const { encryptIntegrationCredentials } = await import("@/lib/integrations/credentials");
const { mailboxes, outreachCampaigns, outreachLeads, outreachMailboxQueue, outreachEmails } = await import("@/lib/outreach/schema");
const { buildMailboxQueues } = await import("@/lib/outreach/buildQueue");
const { runSchedulerTick } = await import("@/lib/outreach/scheduler");
const { flushSameDayQueueRefreshes } = await import("@/lib/outreach/queueRefresh");
const { ingestGmailReply } = await import("@/lib/outreach/replyBridge");
const { createStepLogger } = await import("@/lib/debugLog");
const { campaigns: linkedinCampaigns, leads: linkedinLeads } = await import("@/lib/linkedin/schema");
const { runInOrganization } = await import("@/lib/tenancy/scope");
const { ensureCrmDefaults } = await import("@/lib/crm/defaults");
const { ingestInboundReply } = await import("@/lib/crm/conversations");
const { handleClassificationJob } = await import("@/lib/crm/handlers");
const { generateDraftForStep } = await import("@/lib/crm/drafts");
const { createManualReferral, startReferral, listRecordReferrals } = await import("@/lib/crm/referrals");
const { createSequence, publishSequence, assignSubcategorySequence, updateSequence } = await import("@/lib/crm/sequences");
const { crmConversationMessages, crmConversations, crmDrafts, crmJobs, crmRecords, crmSequenceRuns, crmSequenceStepRuns, crmSubcategories } = await import("@/lib/crm/schema");
type SendEmail = typeof import("@/lib/outreach/gmail").sendEmail;
type ClassificationCompletion = import("@/lib/crm/ai/types").ClassificationCompletion;
type DraftCompletion = import("@/lib/crm/ai/draft").DraftCompletion;

const token = crypto.randomUUID().slice(0, 8);
const MAILBOX = `pulkit-${token}@send.test`;
const OTHER_MAILBOX = `other-${token}@send.test`;
const PRIYA = `priya-${token}@rb.test`;
const RAHUL = `rahul-${token}@rb.test`;
const THREAD = `gmail-thread-${token}`;
const PRIYA_MESSAGE_ID = `<priya-reply-${token}@rb.test>`;
const DAY = 86_400_000;
const ALWAYS = {
  timezone: "UTC",
  days: Object.fromEntries(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((day) => [day, { enabled: true, from: "00:00", to: "23:59" }])),
};
const REFERRAL_SEQUENCE = [
  { stepNumber: 1, waitDays: 0, subject: "{{referrerFirstName|Your colleague}} suggested I reach out", body: "Hi {{firstName|there}},\n\n{{referrerFirstName|A colleague of yours}} mentioned you run the ads at {{referrerBrand|your company}}.\n\n%signature%" },
  { stepNumber: 2, waitDays: 2, subject: "", body: "{{firstName|Hi}} - here's the 2 min walkthrough.\n\n%signature%" },
  { stepNumber: 3, waitDays: 3, subject: "A fresh subject", body: "Last note from me.\n\n%signature%" },
];

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const classifyAs = (subcategoryKey: string): ClassificationCompletion => async () => ({
  text: JSON.stringify({ categoryKey: "other", subcategoryKey, confidence: 0.95, reasoning: "fixture", suggestedNextActionAt: null }),
  provider: "openrouter", model: "test/classifier", request: { fixture: true }, response: { fixture: true },
});
const draftCompletion: DraftCompletion = async () => ({
  text: JSON.stringify({ subject: "Re: Ads for Durex", bodyText: "Thanks Priya, could you share Rahul's email?", bodyHtml: null, addressTo: null }),
  provider: "openrouter", model: "test/drafter", request: { fixture: true }, response: { fixture: true },
});
const sent: Array<{ from: string; to: string; cc: string[]; bcc: string[]; subject: string; text: string; threadId?: string; inReplyTo?: string; references?: string[]; messageId: string }> = [];
const fakeSend: SendEmail = async (input) => {
  const messageId = `<sent-${crypto.randomUUID()}@send.test>`;
  sent.push({ from: input.from, to: input.to[0]!, cc: input.cc ?? [], bcc: input.bcc ?? [], subject: input.subject, text: input.text, threadId: input.threadId, inReplyTo: input.inReplyTo, references: input.references, messageId });
  return { id: `gmail-${crypto.randomUUID()}`, messageId, threadId: input.threadId ?? `thread-${crypto.randomUUID()}` } as Awaited<ReturnType<SendEmail>>;
};

async function tick(orgId: string) {
  await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.organizationId, orgId));
  return runSchedulerTick({ send: fakeSend, now: new Date() });
}

async function main(orgId: string) {
  const { pipelineId } = await ensureCrmDefaults();
  const [mailbox] = await db.select().from(mailboxes).where(eq(mailboxes.emailAddress, MAILBOX));
  assert(mailbox);

  // As in production: "Connected to Different POC" chases the lead for the details, automatically.
  const poc = await createSequence({ name: `POC ${token}`, description: null, steps: [
    { name: "Referrer Shared Contact", delayMinutes: 0, subjectTemplate: null, bodyTemplate: null, aiInstructions: "Thank them; ask for the contact's details.", knowledgeTags: [] },
    { name: "Nudge", delayMinutes: 2 * 24 * 60, subjectTemplate: null, bodyTemplate: null, aiInstructions: "Nudge for the details.", knowledgeTags: [] },
  ] });
  await publishSequence(poc.id);
  await updateSequence(poc.id, { autoSendFollowUps: true });
  const [pocStage] = await db.select().from(crmSubcategories).where(and(eq(crmSubcategories.pipelineId, pipelineId), eq(crmSubcategories.key, "connected_to_different_poc")));
  assert(pocStage);
  await assignSubcategorySequence(pocStage.id, { sequenceId: poc.id });

  // Priya replies on our thread in MAILBOX, naming Rahul; the CRM drafts its usual reply to her.
  const priya = await withLeadTransaction((tx) => upsertPerson(tx, {
    email: PRIYA, firstName: "Priya", lastName: "Shah", fullName: "Priya Shah", linkedinUrl: null, title: "CMO",
    company: { domain: `rb-${token}.test`, name: "RB" }, raw: { emailName: "Durex" }, source: "referral-e2e",
  }));
  const inbound = await ingestInboundReply({
    personId: priya.id, channel: "email", accountRef: MAILBOX, providerThreadId: THREAD, providerContactId: PRIYA,
    idempotencyKey: `in-${token}`, providerMessageId: PRIYA_MESSAGE_ID, subject: "Re: Ads for Durex",
    bodyText: "Not my area. Please speak to Rahul, he runs growth.", sentAt: new Date(Date.now() - 60_000),
    raw: { messageId: PRIYA_MESSAGE_ID, from: PRIYA, to: [MAILBOX], cc: [] } as Record<string, unknown>,
  });
  const recordId = inbound.record.id;
  const [job] = await db.select().from(crmJobs).where(and(eq(crmJobs.kind, "classification"), eq(crmJobs.entityId, inbound.message.id))).limit(1);
  await handleClassificationJob(job!, { complete: classifyAs("connected_to_different_poc") });
  const [run] = await db.select().from(crmSequenceRuns).where(and(eq(crmSequenceRuns.crmRecordId, recordId), eq(crmSequenceRuns.status, "active")));
  assert(run, "Priya's record chases her for the contact");
  const [replyStep] = await db.select().from(crmSequenceStepRuns).where(eq(crmSequenceStepRuns.sequenceRunId, run.id)).orderBy(asc(crmSequenceStepRuns.createdAt)).limit(1);
  await generateDraftForStep(replyStep!.id, { complete: draftCompletion });

  // The standing Urgent Referral campaigns, and an older Medium one with leads waiting.
  const [referralCampaign] = await db.insert(outreachCampaigns).values({ organizationId: orgId, name: "Referral", status: "active", priority: "urgent", sequence: REFERRAL_SEQUENCE }).returning();
  const [linkedinCampaign] = await db.insert(linkedinCampaigns).values({ organizationId: orgId, name: "Referral", status: "ACTIVE", priority: "urgent" }).returning();
  const [cold] = await db.insert(outreachCampaigns).values({ organizationId: orgId, name: "Cold", status: "active", priority: "medium", sequence: [{ stepNumber: 1, waitDays: 0, subject: "Cold hello", body: "Cold body" }] }).returning();
  // Priya came from this campaign: that is how the thread started.
  await db.insert(outreachLeads).values({ personId: priya.id, campaignId: cold!.id, mailboxId: mailbox.id, sequenceStatus: "reply_received", currentStep: 1, createdAt: new Date(Date.now() - 20 * DAY) });
  for (let i = 0; i < 3; i++) {
    const [p] = await db.insert(people).values({ organizationId: orgId, email: `cold-${i}-${token}@lead.test`, firstName: `cold${i}`, source: "referral-e2e" }).returning();
    await db.insert(outreachLeads).values({ personId: p!.id, campaignId: cold!.id, sequenceStatus: "pending", createdAt: new Date(Date.now() - 10 * DAY) });
  }

  await createManualReferral(recordId, { name: "Rahul Mehta", email: RAHUL, linkedinUrl: `https://www.linkedin.com/in/rahul-${token}`, role: "Head of Growth" }, "e2e");
  await createManualReferral(recordId, { name: "Anita Rao", email: `anita-${token}@rb.test`, anonymous: true }, "e2e");
  const listed = await listRecordReferrals(recordId);
  const rahulReferral = listed.find((row) => row.name === "Rahul Mehta")!;
  const anitaReferral = listed.find((row) => row.name === "Anita Rao")!;

  await check("the box offers the referrer's mailbox, her thread and a Cc; an anonymous referral gets only the mailbox", async () => {
    assert.deepEqual(rahulReferral.emailOptions, { mailbox: MAILBOX, threadSubject: "Re: Ads for Durex", referrerEmail: PRIYA, referrerName: "Priya Shah" });
    assert.deepEqual(anitaReferral.emailOptions, { mailbox: MAILBOX, threadSubject: null, referrerEmail: null, referrerName: null });
  });

  await check("an option the referral does not allow is refused before anything changes; it stays pending", async () => {
    await assert.rejects(
      () => startReferral(anitaReferral.id, { channels: { email: referralCampaign!.id }, email: { sameThread: true } }, "Pulkit"),
      /Untick "Same thread"/,
    );
    await assert.rejects(
      () => startReferral(anitaReferral.id, { channels: { email: referralCampaign!.id }, email: { ccReferrer: true } }, "Pulkit"),
      /Choose "Don't copy"/,
    );
    const leads = await db.select().from(outreachLeads).where(eq(outreachLeads.campaignId, referralCampaign!.id));
    assert.equal(leads.length, 0);
    assert.equal((await listRecordReferrals(recordId)).find((row) => row.id === anitaReferral.id)?.status, "pending");
  });

  let rahulLeadId = "";
  env.NODE_ENV = "production";
  try {
    await check("approving adds Rahul to the campaign with the mailbox, the thread and the Cc, and starts it today", async () => {
      const started = await startReferral(rahulReferral.id, { channels: { email: referralCampaign!.id, linkedin: linkedinCampaign!.id }, email: { sameMailbox: true, sameThread: true, ccReferrer: true } }, "Pulkit");
      assert.equal(started.results.email?.outcome, "enrolled", started.results.email?.message ?? "");
      assert.equal(started.results.linkedin?.outcome, "enrolled", started.results.linkedin?.message ?? "");
      assert.match(started.results.email?.message ?? "", new RegExp(`replies on the referrer's thread from ${MAILBOX}, Cc ${PRIYA}`));
      const [lead] = await db.select().from(outreachLeads).where(eq(outreachLeads.campaignId, referralCampaign!.id));
      assert(lead);
      rahulLeadId = lead.id;
      assert.equal(lead.mailboxId, mailbox.id);
      assert.deepEqual(lead.replyThread, { threadId: THREAD, inReplyTo: PRIYA_MESSAGE_ID, references: [PRIYA_MESSAGE_ID], subject: "Re: Ads for Durex" });
      assert.deepEqual(lead.ccEmails, [PRIYA]);
      assert.deepEqual(await flushSameDayQueueRefreshes(), [orgId], "the Urgent campaign rebuilt today's queue");
    });
  } finally {
    env.NODE_ENV = ORIGINAL_NODE_ENV;
  }

  await check("Priya's own 'share the contact' follow-ups end, and her draft no longer waits", async () => {
    const [record] = await db.select().from(crmRecords).where(eq(crmRecords.id, recordId));
    assert.equal(record!.workflowState, "idle");
    const active = await db.select().from(crmSequenceRuns).where(and(eq(crmSequenceRuns.crmRecordId, recordId), eq(crmSequenceRuns.status, "active")));
    assert.equal(active.length, 0);
    const open = await db.select().from(crmDrafts).where(and(eq(crmDrafts.crmRecordId, recordId), eq(crmDrafts.status, "awaiting_review")));
    assert.equal(open.length, 0);
  });

  await check("Rahul is first in the referrer's mailbox queue, ahead of the older Cold leads", async () => {
    const rows = await db.select({ leadId: outreachMailboxQueue.leadId }).from(outreachMailboxQueue).where(eq(outreachMailboxQueue.mailboxId, mailbox.id)).orderBy(asc(outreachMailboxQueue.position));
    assert.equal(rows[0]?.leadId, rahulLeadId);
  });

  await check("the first step goes out on its own: same mailbox, Priya's Gmail thread, Re: her subject, Priya in Cc", async () => {
    for (let i = 0; i < 2 && !sent.some((email) => email.to === RAHUL); i++) await tick(orgId);
    const first = sent.find((email) => email.to === RAHUL)!;
    assert(first, "Rahul's first email was sent");
    assert.equal(first.from, MAILBOX);
    assert.deepEqual(first.cc, [PRIYA]);
    assert.equal(first.subject, "Re: Ads for Durex");
    assert.equal(first.threadId, THREAD);
    assert.equal(first.inReplyTo, PRIYA_MESSAGE_ID);
    assert.deepEqual(first.references, [PRIYA_MESSAGE_ID]);
    assert.match(first.text, /^Hi Rahul,\n\nPriya mentioned you run the ads at Durex\./);
  });

  await check("the follow-ups stay on the thread with Priya in Cc, replying to our previous email, even a step with its own subject", async () => {
    for (const step of [2, 3]) {
      // Time passes: the lead is due and its earlier emails are older than the minimum gap
      // between emails to one person (Sending rule followUpMinGapHours), shifted together so their order holds.
      await db.update(outreachEmails).set({ sentAt: sql`${outreachEmails.sentAt} - interval '3 days'` }).where(eq(outreachEmails.leadId, rahulLeadId));
      await db.update(outreachLeads).set({ nextSendAt: new Date(Date.now() - 1_000) }).where(eq(outreachLeads.id, rahulLeadId));
      await buildMailboxQueues({ organizationIds: [orgId] });
      const before = sent.filter((email) => email.to === RAHUL).length;
      for (let i = 0; i < 3 && sent.filter((email) => email.to === RAHUL).length === before; i++) await tick(orgId);
      const mine = sent.filter((email) => email.to === RAHUL);
      assert.equal(mine.length, step, `step ${step} sent`);
      const last = mine.at(-1)!;
      const previous = mine.at(-2)!;
      assert.equal(last.from, MAILBOX);
      assert.equal(last.subject, "Re: Ads for Durex");
      assert.equal(last.threadId, THREAD);
      assert.deepEqual(last.cc, [PRIYA]);
      assert.equal(last.inReplyTo, previous.messageId);
      assert.deepEqual(last.references, [PRIYA_MESSAGE_ID, ...mine.slice(0, -1).map((email) => email.messageId)]);
    }
  });

  await check("Rahul's reply on the thread lands on his own record with the campaign's emails, and stops his outreach; Priya's record is untouched", async () => {
    // Back on the campaign's last step, so a reply has something to stop.
    await db.update(outreachLeads).set({ sequenceStatus: "in_follow_up", currentStep: 2, nextSendAt: new Date(Date.now() + DAY) }).where(eq(outreachLeads.id, rahulLeadId));
    const [priyaBefore] = await db.select().from(crmRecords).where(eq(crmRecords.id, recordId));
    const result = await ingestGmailReply(MAILBOX, {
      gmailMessageId: `rahul-reply-${token}`, threadId: THREAD, fromEmail: RAHUL, fromName: "Rahul Mehta",
      toEmail: MAILBOX, to: [{ email: MAILBOX, name: null }], cc: [{ email: PRIYA, name: null }], replyTo: [], ccEmails: [PRIYA],
      subject: "Re: Ads for Durex", bodyText: "Sure, send the video.", messageId: `<rahul-${token}@rb.test>`, inReplyTo: null, internalDate: new Date(),
    } as never, createStepLogger());
    const [rahulPerson] = await db.select().from(people).where(eq(people.email, RAHUL));
    const [rahulRecord] = await db.select().from(crmRecords).where(eq(crmRecords.personId, rahulPerson!.id));
    assert(rahulRecord, "Rahul has a record of his own");
    assert.equal(result.leadId, rahulRecord.id);
    const [priyaAfter] = await db.select().from(crmRecords).where(eq(crmRecords.id, recordId));
    assert.equal(priyaAfter!.latestInboundMessageId, priyaBefore!.latestInboundMessageId, "nothing new on Priya's record");
    const [rahulConversation] = await db.select().from(crmConversations).where(eq(crmConversations.crmRecordId, rahulRecord.id));
    assert.equal(rahulConversation!.providerThreadId, THREAD, "his conversation is on the same Gmail thread");
    assert.equal(rahulConversation!.accountRef, MAILBOX);
    const messages = await db.select().from(crmConversationMessages).where(eq(crmConversationMessages.conversationId, rahulConversation!.id)).orderBy(asc(crmConversationMessages.sentAt));
    const campaignEmails = messages.filter((message) => message.direction === "outbound" && (message.raw as { source?: string } | null)?.source === "outreach_emails");
    const rahulEmails = await db.select({ id: outreachEmails.id }).from(outreachEmails).where(and(eq(outreachEmails.leadId, rahulLeadId), eq(outreachEmails.status, "sent")));
    assert.equal(campaignEmails.length, rahulEmails.length, "every campaign email to Rahul is in his conversation");
    assert.equal(messages.at(-1)!.bodyText, "Sure, send the video.");
    assert.equal(messages.at(-1)!.id, rahulRecord.latestInboundMessageId);
    const [lead] = await db.select().from(outreachLeads).where(eq(outreachLeads.id, rahulLeadId));
    assert.equal(lead!.sequenceStatus, "reply_received", "Rahul's campaign stopped");
    const [linkedin] = await db.select().from(linkedinLeads).where(eq(linkedinLeads.campaignId, linkedinCampaign!.id));
    assert.equal(linkedin!.status, "REPLIED", "Rahul's LinkedIn stopped");
  });

  await check("Priya writing again on the same thread still lands on Priya's record", async () => {
    const result = await ingestGmailReply(MAILBOX, {
      gmailMessageId: `priya-again-${token}`, threadId: THREAD, fromEmail: PRIYA, fromName: "Priya Shah",
      toEmail: MAILBOX, to: [{ email: MAILBOX, name: null }], cc: [{ email: RAHUL, name: null }], replyTo: [], ccEmails: [RAHUL],
      subject: "Re: Ads for Durex", bodyText: "Great, over to you Rahul.", messageId: `<priya-again-${token}@rb.test>`, inReplyTo: null, internalDate: new Date(),
    } as never, createStepLogger());
    assert.equal(result.leadId, recordId);
    const [priyaAfter] = await db.select().from(crmRecords).where(eq(crmRecords.id, recordId));
    const [message] = await db.select().from(crmConversationMessages).where(eq(crmConversationMessages.id, priyaAfter!.latestInboundMessageId!));
    assert.equal(message!.bodyText, "Great, over to you Rahul.");
  });

  await check("Bcc instead of Cc: Priya is blind-copied on every step, never in Cc", async () => {
    const dev = await createManualReferral(recordId, { name: "Dev Shah", email: `dev-${token}@rb.test` }, "e2e");
    const started = await startReferral(dev.id, { channels: { email: referralCampaign!.id }, email: { sameThread: true, bccReferrer: true } }, "Pulkit");
    assert.equal(started.results.email?.outcome, "enrolled", started.results.email?.message ?? "");
    assert.match(started.results.email?.message ?? "", new RegExp(`Bcc ${PRIYA}`));
    await assert.rejects(
      () => startReferral(dev.id, { channels: { email: referralCampaign!.id }, email: { ccReferrer: true, bccReferrer: true } }, "Pulkit"),
      /not both/,
    );
    await buildMailboxQueues({ organizationIds: [orgId] });
    for (let i = 0; i < 4 && !sent.some((email) => email.to.startsWith("dev-")); i++) await tick(orgId);
    const email = sent.find((row) => row.to.startsWith("dev-"))!;
    assert(email, "Dev's email was sent");
    assert.deepEqual(email.bcc, [PRIYA]);
    assert.deepEqual(email.cc, []);
    assert.equal(email.threadId, THREAD);
    assert.equal(email.from, MAILBOX);
  });

  await check("'same mailbox' alone pins the sender but starts a fresh email, without Cc", async () => {
    const vik = await createManualReferral(recordId, { name: "Vik Rao", email: `vik-${token}@rb.test` }, "e2e");
    const started = await startReferral(vik.id, { channels: { email: referralCampaign!.id }, email: { sameMailbox: true } }, "Pulkit");
    assert.equal(started.results.email?.outcome, "enrolled", started.results.email?.message ?? "");
    const [lead] = await db.select().from(outreachLeads).innerJoin(people, eq(people.id, outreachLeads.personId))
      .where(and(eq(outreachLeads.campaignId, referralCampaign!.id), sql`${people.email} like 'vik-%'`));
    assert.equal(lead!.outreach_leads.mailboxId, mailbox.id);
    assert.equal(lead!.outreach_leads.replyThread, null);
    assert.equal(lead!.outreach_leads.ccEmails, null);
    await buildMailboxQueues({ organizationIds: [orgId] });
    for (let i = 0; i < 4 && !sent.some((email) => email.to.startsWith("vik-")); i++) await tick(orgId);
    const email = sent.find((row) => row.to.startsWith("vik-"))!;
    assert(email, "Vik's email was sent");
    assert.equal(email.from, MAILBOX, "from the referrer's mailbox although the round robin starts with the other one");
    assert.equal(email.subject, "Priya suggested I reach out");
    assert.equal(email.threadId, undefined);
    assert.deepEqual(email.cc, []);
  });
}

const [org] = await db.insert(organizations).values({ name: `Referral campaign e2e ${token}`, slug: `referral-campaign-e2e-${token}` }).returning();
assert(org);
await runInOrganization(org.id, async () => {
  const [provider] = await db.insert(gridProviders).values({ organizationId: org.id, key: "platform-google", name: "google", enabled: true }).returning();
  await db.insert(gridProviderCredentials).values({ providerId: provider!.id, encryptedPayload: encryptIntegrationCredentials({ serviceAccountJson: "{}", adminEmail: "admin@e2e.test" }) });
  // The other mailbox first, so the round robin would pick it: the pin must win.
  await db.insert(mailboxes).values({ organizationId: org.id, emailAddress: OTHER_MAILBOX, status: "connected", dailySendLimit: 30, workingHours: ALWAYS as never });
  await db.insert(mailboxes).values({ organizationId: org.id, emailAddress: MAILBOX, status: "connected", dailySendLimit: 30, workingHours: ALWAYS as never });
  await main(org.id);
}).then(() => {
  console.log(`\n${passed} checks passed. Fake AI, Gmail and Unipile only: nothing left this machine.`);
  process.exit(0);
}, (error) => {
  console.error(error);
  process.exit(1);
});

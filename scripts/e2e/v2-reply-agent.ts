/**
 * Phase 6 proof on a disposable local database: Agent 04 answers replies on
 * V2 enrollments' threads through the real ingest, classification and CRM
 * draft path, with the model stubbed by synthetic outputs and a fake Gmail:
 *
 *   DATABASE_SSL=disable DATABASE_URL=postgres://…@127.0.0.1:…/<throwaway> \
 *     bun run --conditions=react-server scripts/e2e/v2-reply-agent.ts
 *
 * Covers: the reply pauses the campaign; Agent 04 drafts Body_Text with its
 * audit; a bare "stop" suppresses before any model; the fallback writer is
 * held for review, marked and checked; a booking is stated only when the
 * provider-settled proposal matches exactly; a pending booking, a manual
 * booking mode and a mismatched event go to a person; an expired invitation
 * is closed; a superseded inbound never reaches the agent; two schedulers
 * send one follow-up; tenancy.
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { firstTouchOutput, followUpOutput, openRouterStub, replyOutput, researchOutput, sequenceOutput } from "./v2/synthetic";
import type { V2Record } from "@/lib/outreach/v2/types";

const url = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost", "::1"].includes(url.hostname)) throw new Error("Refusing to run against a non-local DATABASE_URL.");
process.env.BETTER_AUTH_URL = "https://agentsdr-test.example";
delete process.env.PAUSE_EMAIL_OUTBOUND;

const { db } = await import("@/lib/db");
const { runInOrganization } = await import("@/lib/tenancy/scope");
const { gridProviderCredentials, gridProviders } = await import("@/lib/grid/schema");
const { encryptIntegrationCredentials } = await import("@/lib/integrations/credentials");
const { saveByokSettings } = await import("@/lib/ai/byok");
const { approvePromptVersion, createPromptDraft, publishPromptVersion } = await import("@/lib/agent-prompts/store");
const { promptDraft } = await import("@/lib/agent-prompts/config");
const { v2PackagePrompt } = await import("@/lib/agent-prompts/v2/agents");
const { approveOrganizationProfile } = await import("@/lib/organization-intelligence/store");
const { blankProfile } = await import("@/lib/organization-intelligence/profile");
const { createCampaign, getCampaign, setCampaignStatus, updateCampaignMailboxes } = await import("@/lib/outreach/campaigns");
const { approveCampaignIntelligence, saveCampaignIntelligence } = await import("@/lib/outreach/intelligence/strategy");
const { addPeopleToEmailCampaign } = await import("@/lib/leads/campaignAssignments");
const { buildMailboxQueues } = await import("@/lib/outreach/buildQueue");
const { updateEmailitConsent } = await import("@/lib/outreach/emailit/campaign");
const { runSchedulerTick } = await import("@/lib/outreach/scheduler");
const { defaultContext } = await import("@/lib/outreach/v2/context");
const { emailDigest } = await import("@/lib/imported-leads/activity");
const { mailboxes, outreachEmails, outreachLeads, suppressionList } = await import("@/lib/outreach/schema");
const { companies, people } = await import("@/lib/leads/schema");
const { leadResearch } = await import("@/lib/research/schema");
const { ingestGmailReply } = await import("@/lib/outreach/replyBridge");
const { createStepLogger } = await import("@/lib/debugLog");
const { ensureCrmDefaults } = await import("@/lib/crm/defaults");
const { handleClassificationJob } = await import("@/lib/crm/handlers");
const { generateDraftForStep, generateFallbackDraft } = await import("@/lib/crm/drafts");
const { isPersonDoNotContact } = await import("@/lib/crm/policies");
const { crmClassifications, crmDrafts, crmJobs, crmMeetings, crmRecords, crmSequences, crmSubcategories } = await import("@/lib/crm/schema");
const { meetingProposals } = await import("@/lib/scheduling/schema");
const { v2ReplyScope } = await import("@/lib/outreach/v2/reply.server");
type ClassificationCompletion = import("@/lib/crm/ai/types").ClassificationCompletion;
type DraftCompletion = import("@/lib/crm/ai/draft").DraftCompletion;
type Kind = Parameters<typeof replyOutput>[1];

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`);
  if (!ok) failures += 1;
}

// --- The model: synthetic outputs; Agent 04's behaviour is chosen per person. ---
const replyKind = new Map<string, Kind>();
const replyCalls: { email: string | null; record: V2Record }[] = [];
globalThis.fetch = openRouterStub((agent, record) => {
  if (agent === "v2Research") return researchOutput(record);
  if (agent === "v2FirstTouch") return firstTouchOutput(record);
  if (agent === "v2FollowUp") return followUpOutput(record);
  if (agent === "v2Sequence") return sequenceOutput(record);
  return replyOutput(record, replyKind.get(record.person.email ?? "") ?? "draft");
}, (agent, record) => { if (agent === "v2Reply") replyCalls.push({ email: record.person.email, record }); });

const classifyAs = (categoryKey: string, subcategoryKey: string): ClassificationCompletion => async () => ({
  text: JSON.stringify({ categoryKey, subcategoryKey, confidence: 0.95, reasoning: "fixture", suggestedNextActionAt: null }),
  provider: "openrouter", model: "test/classifier", request: { fixture: true }, response: { fixture: true },
});
const fallbackBody = { value: "Thanks for the note. Happy to share more; would a short call next week help?" };
const writer: DraftCompletion = async () => ({
  text: JSON.stringify({ subject: "Re: your question", bodyText: fallbackBody.value, bodyHtml: null, addressTo: null }),
  provider: "openrouter", model: "test/writer", request: { fixture: true }, response: { fixture: true },
});

const run = randomUUID().slice(0, 8);
const sent: { to: string; subject: string; messageId: string; threadId: string }[] = [];
const send = async (email: { to: string[]; subject: string; threadId?: string }) => {
  const n = `${run}-${sent.length + 1}`;
  const row = { to: email.to[0]!, subject: email.subject, messageId: `<g${n}@v2.test>`, threadId: email.threadId ?? `thread-${n}` };
  sent.push(row);
  return { id: `g${n}`, messageId: row.messageId, threadId: row.threadId };
};
const allDays = { timezone: "UTC", days: Object.fromEntries(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
  .map((day) => [day, { enabled: true, from: "00:00", to: "23:59" }])) } as never;

const orgId = randomUUID();
const otherId = randomUUID();
const userId = randomUUID();
for (const [id, name] of [[orgId, "Northwind Learning"], [otherId, "Other Org"]] as const) {
  await db.execute(sql`insert into organizations (id, name, slug, created_at) values (${id}::uuid, ${name}, ${`v2r-${id.slice(0, 8)}`}, now())`);
}
await db.execute(sql`insert into users (id, name, email, email_verified, created_at, updated_at) values (${userId}, 'Operator', ${`op-${orgId.slice(0, 8)}@example.test`}, true, now(), now())`);
const MAILBOX = `sender-${orgId.slice(0, 8)}@northwind.test`;
let meeraId = ""; let meeraThread = "";

await runInOrganization(orgId, async () => {
  await approveOrganizationProfile(blankProfile("Northwind Learning"), 0, userId);
  const [connection] = await db.insert(gridProviders).values({ organizationId: orgId, key: "ai-openrouter-fixture", name: "Fixture", enabled: true,
    config: { aiProviderKey: "openrouter", verification: { status: "verified" } } }).returning();
  await db.insert(gridProviderCredentials).values({ providerId: connection!.id, encryptedPayload: encryptIntegrationCredentials({ apiKey: "fixture-key" }) });
  await saveByokSettings({ connectionId: connection!.id, providers: ["openrouter"], modelsByProvider: { openrouter: ["fixture/model"] },
    defaultModel: { provider: "openrouter", modelId: "fixture/model" }, transcriptionModel: null, byokOnlyConfirmed: false });
  for (const agent of ["v2Research", "v2Sequence", "v2FirstTouch", "v2FollowUp", "v2Reply"] as const) {
    await createPromptDraft(agent, 0, promptDraft.parse({ ...v2PackagePrompt(agent, "Northwind Learning"), summary: "V2 e2e" }), userId);
    await approvePromptVersion(agent, 1, userId);
    await publishPromptVersion(agent, 1, userId);
  }
  const [gmail] = await db.insert(mailboxes).values({ organizationId: orgId, status: "connected", emailAddress: MAILBOX, workingHours: allDays }).returning();
  const { pipelineId } = await ensureCrmDefaults();
  const [information] = await db.select().from(crmSubcategories).where(and(eq(crmSubcategories.pipelineId, pipelineId), eq(crmSubcategories.name, "Information Requested")));
  const classify = classifyAs("interested", information!.key);

  const person = async (first: string) => {
    const email = `${first.toLowerCase()}-${run}@contoso.test`;
    const [company] = await db.insert(companies).values({ organizationId: orgId, name: `${first} Works`, domain: `${first.toLowerCase()}-${run}.test`, source: "manual" }).returning();
    const [row] = await db.insert(people).values({ organizationId: orgId, source: "fixture", email, firstName: first, lastName: "Tester",
      fullName: `${first} Tester`, title: "Head of Operations", companyId: company!.id }).returning();
    await db.insert(leadResearch).values({ organizationId: orgId, subjectKey: `person:${row!.id}`, personId: row!.id, origin: "agent", status: "complete",
      facts: [{ id: "fact-plant", text: `${first}'s team opened a new plant.`, sources: [], grounded: true }], verification: "verified", digest: `d-${row!.id}`,
      emailDigest: emailDigest(email), emailStatus: "Verified", researchedAt: new Date(), expiresAt: new Date(Date.now() + 30 * 86_400_000) });
    return row!;
  };
  const names = ["Meera", "Ravi", "Sana", "Leo", "Nia", "Omar", "Priya", "Zara", "Kai"] as const;
  const crowd = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await person(name)] as const))) as Record<typeof names[number], typeof people.$inferSelect>;
  meeraId = crowd.Meera.id;

  const brief = { objective: "Introduce the programme", audience: "Operations leaders", positioning: "Practical training", claims: "Only approved facts", instructions: "" };
  const context = { ...defaultContext("corporate", "Asia/Kolkata"), primaryOffering: "Operator training", objective: "Introduce the programme" };
  const campaign = await createCampaign({ name: "Corporate V2 replies", ai: { mode: "automatic" }, context });
  const saved = await saveCampaignIntelligence(campaign.id, 0, { mode: "automatic", brief, steps: campaign.intelligence!.steps });
  await approveCampaignIntelligence(campaign.id, saved.revision, userId);
  await addPeopleToEmailCampaign(campaign.id, Object.values(crowd).map((row) => row.id));
  for (const lead of await db.select().from(outreachLeads).where(eq(outreachLeads.campaignId, campaign.id))) {
    await updateEmailitConsent(campaign.id, lead.id, "Fixture opted in", userId);
  }
  await updateCampaignMailboxes(campaign.id, [gmail!.id]);
  await setCampaignStatus(campaign.id, "active", (await getCampaign(campaign.id))!);
  const tick = async () => {
    await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, gmail!.id));
    await buildMailboxQueues({ organizationIds: [orgId] });
    for (let i = 0; i < 12; i += 1) {
      await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, gmail!.id));
      await runSchedulerTick({ send });
    }
  };
  for (let i = 0; i < 4 && sent.length < names.length; i += 1) await tick();
  check("every first touch went out once", names.every((name) => sent.filter((email) => email.to === crowd[name].email).length === 1), sent.length);
  const leadOf = async (personId: string) => (await db.select().from(outreachLeads).where(and(eq(outreachLeads.campaignId, campaign.id), eq(outreachLeads.personId, personId))))[0]!;
  const firstOf = (row: typeof people.$inferSelect) => sent.find((email) => email.to === row.email)!;
  meeraThread = firstOf(crowd.Meera).threadId;

  // --- Two schedulers on one due follow-up: one send. ---
  const ravi = await leadOf(crowd.Ravi.id);
  await db.update(outreachEmails).set({ sentAt: new Date(Date.now() - 4 * 86_400_000) }).where(eq(outreachEmails.leadId, ravi.id));
  await db.update(outreachLeads).set({ nextSendAt: new Date(Date.now() - 60_000) }).where(eq(outreachLeads.id, ravi.id));
  await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, gmail!.id));
  await buildMailboxQueues({ organizationIds: [orgId] });
  await Promise.all([runSchedulerTick({ send }), runSchedulerTick({ send }), runSchedulerTick({ send })]);
  for (let i = 0; i < 4; i += 1) { await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, gmail!.id)); await runSchedulerTick({ send }); }
  const raviSends = await db.select().from(outreachEmails).where(and(eq(outreachEmails.leadId, ravi.id), eq(outreachEmails.status, "sent")));
  check("concurrent schedulers send FU1 exactly once and advance the lead once", raviSends.length === 2 && raviSends.filter((row) => row.stepNumber === 2).length === 1
    && (await leadOf(crowd.Ravi.id)).currentStep === 2, raviSends.map((row) => row.stepNumber));

  // --- The real inbound path: ingest pauses outreach, classification, then the draft job. ---
  const reply = async (row: typeof people.$inferSelect, body: string, extra = "") => {
    const first = firstOf(row);
    const messageId = `<reply-${row.firstName}-${extra}${run}@contoso.test>`;
    const result = await ingestGmailReply(MAILBOX, {
      gmailMessageId: `in-${row.firstName}-${extra}${run}`, threadId: first.threadId, fromEmail: row.email, fromName: row.fullName,
      toEmail: MAILBOX, to: [{ email: MAILBOX, name: null }], cc: [], replyTo: [], ccEmails: [], subject: `Re: ${first.subject}`, bodyText: body,
      messageId, inReplyTo: first.messageId, internalDate: new Date(),
    } as never, createStepLogger());
    const [record] = await db.select().from(crmRecords).where(eq(crmRecords.personId, row.id));
    return { recordId: record!.id, messageId: record!.latestInboundMessageId!, result };
  };
  const classifyReply = async (messageId: string) => {
    const [job] = await db.select().from(crmJobs).where(and(eq(crmJobs.kind, "classification"), eq(crmJobs.entityId, messageId))).limit(1);
    await handleClassificationJob(job!, { complete: classify });
  };
  const draftReply = async (recordId: string, messageId: string) => {
    const [classification] = await db.select().from(crmClassifications).where(eq(crmClassifications.messageId, messageId)).orderBy(desc(crmClassifications.createdAt)).limit(1);
    const [job] = await db.select().from(crmJobs).where(and(eq(crmJobs.kind, "initial_draft"), eq(crmJobs.entityId, classification!.id))).limit(1);
    if (!job) return { job: null, draft: null };
    const stepRunId = typeof job.payload.stepRunId === "string" ? job.payload.stepRunId : null;
    try {
      return { job, draft: stepRunId ? await generateDraftForStep(stepRunId, { complete: writer }) : await generateFallbackDraft(recordId, { complete: writer }) };
    } catch (error) {
      return { job, draft: null, error: (error as Error).message };
    }
  };
  const latestDraft = async (recordId: string) => (await db.select().from(crmDrafts).where(eq(crmDrafts.crmRecordId, recordId)).orderBy(desc(crmDrafts.updatedAt)).limit(1))[0];
  const callsFor = (row: typeof people.$inferSelect) => replyCalls.filter((call) => call.email === row.email);
  // Every reply sequence may send on its own: only an eligible V2 draft may use that.
  await db.update(crmSequences).set({ autoSendReply: true }).where(eq(crmSequences.organizationId, orgId));

  // Meera: Agent 04 drafts the reply.
  const meera = await reply(crowd.Meera, "What would this add to our internal training?");
  check("the reply paused Meera's campaign", (await leadOf(crowd.Meera.id)).sequenceStatus === "reply_received");
  await classifyReply(meera.messageId);
  await draftReply(meera.recordId, meera.messageId);
  const meeraDraft = await latestDraft(meera.recordId);
  const meeraCall = callsFor(crowd.Meera)[0];
  const meeraOut = meeraDraft?.response as { v2?: { action?: string; fallback?: boolean; history_draft?: { Body_HTML?: unknown }; sales_intelligence?: { techniques_used: unknown[] }; eligibility?: { status: string } } } | null;
  check("Agent 04 ran once, live, on the inbound being answered", callsFor(crowd.Meera).length === 1 && meeraCall?.record.context.mode === "live"
    && meeraCall.record.inbound?.event_id === meera.messageId && meeraCall.record.state.sequence === null, callsFor(crowd.Meera).length);
  check("the record carries the thread and the first touch as history", Boolean(meeraCall?.record.inbound?.thread_id === meeraThread
    && meeraCall.record.history.some((item) => item.stage === 0 && item.message_id === firstOf(crowd.Meera).messageId)));
  check("the draft is Body_Text with the audit, not the model's HTML", meeraDraft?.status === "awaiting_review" && /^Dear Meera/.test(meeraDraft.aiBodyText ?? "")
    && meeraDraft.aiBodyHtml === null && Boolean(meeraDraft.subject?.startsWith("Re: ")) && (meeraDraft.toEmail === null || meeraDraft.toEmail === crowd.Meera.email) /* null = the record's person */
    && meeraOut?.v2?.action === "draft_reply" && meeraOut.v2.fallback === false && typeof meeraOut.v2.history_draft?.Body_HTML === "object"
    && (meeraOut.v2.sales_intelligence?.techniques_used.length ?? 0) === 3, { status: meeraDraft?.status, html: meeraDraft?.aiBodyHtml, subject: meeraDraft?.subject,
      to: meeraDraft?.toEmail, fallback: meeraOut?.v2?.fallback, bodyHtml: meeraOut?.v2?.history_draft?.Body_HTML, techniques: meeraOut?.v2?.sales_intelligence?.techniques_used.length });
  check("an eligible draft follows the sequence's automatic reply", meeraOut?.v2?.eligibility?.status === "eligible"
    && (meeraDraft?.sequenceStepRunId ? meeraDraft.autoSendAt !== null : meeraDraft?.autoSendAt === null), { step: meeraDraft?.sequenceStepRunId, autoSendAt: meeraDraft?.autoSendAt });
  await db.update(outreachLeads).set({ nextSendAt: new Date(Date.now() - 60_000) }).where(eq(outreachLeads.personId, crowd.Meera.id));
  await tick();
  check("the campaign never sends Meera another step after her reply", sent.filter((email) => email.to === crowd.Meera.email).length === 1);

  // Leo: a bare "stop" suppresses before any model writes anything.
  const leo = await reply(crowd.Leo, "Stop");
  await classifyReply(leo.messageId);
  const leoDraft = await draftReply(leo.recordId, leo.messageId);
  const [leoSuppressed] = await db.select().from(suppressionList).where(and(eq(suppressionList.organizationId, orgId), eq(suppressionList.email, crowd.Leo.email!)));
  check("a bare stop on a V2 thread is Do Not Contact and suppressed, with no draft and no agent run", await isPersonDoNotContact(db, crowd.Leo.id)
    && Boolean(leoSuppressed) && !leoDraft.job && callsFor(crowd.Leo).length === 0, { job: Boolean(leoDraft.job), calls: callsFor(crowd.Leo).length });

  // Ravi: Agent 04 returns nothing valid; the CRM writer stands in, held for a person and marked.
  replyKind.set(crowd.Ravi.email!, "invalid");
  const raviReply = await reply(crowd.Ravi, "Can you send the outline?");
  await classifyReply(raviReply.messageId);
  await draftReply(raviReply.recordId, raviReply.messageId);
  const raviDraft = await latestDraft(raviReply.recordId);
  const raviOut = raviDraft?.response as { v2?: { fallback?: boolean } } | null;
  check("an agent failure falls back to the CRM writer, marked fallback and never sent automatically", raviDraft?.status === "awaiting_review"
    && raviOut?.v2?.fallback === true && raviDraft.autoSendAt === null && callsFor(crowd.Ravi).length >= 1, { status: raviDraft?.status, error: raviDraft?.error, autoSendAt: raviDraft?.autoSendAt });

  // Sana: the agent claims a booking that does not exist (refused), and so does the fallback (refused too).
  replyKind.set(crowd.Sana.email!, "claim_booked");
  fallbackBody.value = "Great, our meeting is booked for Tuesday at 11.";
  const sana = await reply(crowd.Sana, "Tuesday at 11 works.");
  await classifyReply(sana.messageId);
  const sanaResult = await draftReply(sana.recordId, sana.messageId);
  const sanaDraft = await latestDraft(sana.recordId);
  check("neither the agent nor the fallback may state an unconfirmed booking", sanaDraft?.status === "failed" && /V2 checks/.test(sanaDraft.error ?? "")
    && !sanaDraft.autoSendAt, { status: sanaDraft?.status, error: sanaDraft?.error ?? sanaResult.error });
  fallbackBody.value = "Thanks for the note. Happy to share more; would a short call next week help?";

  // Nia: a provider-settled booking that matches exactly; now the agent may say it is booked.
  const slot = { start: new Date(Date.now() + 6 * 86_400_000).toISOString(), end: new Date(Date.now() + 6 * 86_400_000 + 15 * 60_000).toISOString() };
  const seedProposal = async (recordId: string, row: typeof people.$inferSelect, status: "proposed" | "submitting" | "booked", options: { uid?: string; slots?: typeof slot[]; meetingStart?: string } = {}) => {
    const [proposal] = await db.insert(meetingProposals).values({ organizationId: orgId, recordId, provider: "google", target: "host@northwind.test", email: row.email!,
      timezone: "Asia/Kolkata", slots: options.slots ?? [slot], selected: status === "proposed" ? null : slot, status, providerUid: options.uid ?? null }).returning();
    if (status === "booked") {
      await db.insert(crmMeetings).values({ organizationId: orgId, crmRecordId: recordId, personId: row.id, provider: "google", providerBookingUid: options.uid!,
        meetingTimezone: "Asia/Kolkata", status: "booked", startAt: new Date(options.meetingStart ?? slot.start),
        endAt: new Date(new Date(options.meetingStart ?? slot.start).getTime() + 15 * 60_000) });
    }
    return proposal!;
  };
  replyKind.set(crowd.Nia.email!, "claim_booked");
  const nia = await reply(crowd.Nia, "Looking forward to it.");
  await classifyReply(nia.messageId);
  await seedProposal(nia.recordId, crowd.Nia, "booked", { uid: `evt-nia-${run}` });
  await draftReply(nia.recordId, nia.messageId);
  const niaDraft = await latestDraft(nia.recordId);
  const niaCall = callsFor(crowd.Nia).at(-1);
  check("an exactly matching, provider-settled booking is confirmed to the agent and may be stated", niaCall?.record.calendar?.callback_status === "confirmed"
    && niaCall.record.calendar.event_id === `evt-nia-${run}` && niaCall.record.state.meeting_status === "booked"
    && niaDraft?.status === "awaiting_review" && /booked/.test(niaDraft.aiBodyText ?? ""), { calendar: niaCall?.record.calendar?.callback_status, status: niaDraft?.status, error: niaDraft?.error });

  // Omar: the provider's event starts ten minutes off the selected slot — not confirmed, so the claim is refused.
  replyKind.set(crowd.Omar.email!, "claim_booked");
  const omar = await reply(crowd.Omar, "See you then.");
  await classifyReply(omar.messageId);
  await seedProposal(omar.recordId, crowd.Omar, "booked", { uid: `evt-omar-${run}`, meetingStart: new Date(Date.parse(slot.start) + 10 * 60_000).toISOString() });
  await draftReply(omar.recordId, omar.messageId);
  const omarDraft = await latestDraft(omar.recordId);
  const omarCall = callsFor(crowd.Omar)[0];
  check("a booking that does not match the request exactly is never 'booked'", omarCall?.record.calendar?.callback_status === "mismatch"
    && !omarCall.record.calendar.event_id && (omarDraft?.response as { v2?: { fallback?: boolean } } | null)?.v2?.fallback === true
    && !/booked/.test(omarDraft?.aiBodyText ?? ""), { calendar: omarCall?.record.calendar?.callback_status, status: omarDraft?.status });

  // Priya: a booking still in flight at the provider — a person reconciles; the agent is not asked.
  const priya = await reply(crowd.Priya, "Did the invite go out?");
  await classifyReply(priya.messageId);
  await seedProposal(priya.recordId, crowd.Priya, "submitting");
  await draftReply(priya.recordId, priya.messageId);
  const priyaDraft = await latestDraft(priya.recordId);
  const [priyaRecord] = await db.select().from(crmRecords).where(eq(crmRecords.id, priya.recordId));
  check("a pending provider booking goes to a person, with no agent run and no second booking", priyaDraft?.status === "failed"
    && /Needs a person/.test(priyaDraft.error ?? "") && callsFor(crowd.Priya).length === 0 && priyaRecord?.workflowState === "action_required", { status: priyaDraft?.status, error: priyaDraft?.error });

  // Zara: picks an offered slot, but this organization books by hand — a person's, nothing booked.
  replyKind.set(crowd.Zara.email!, "book");
  const zara = await reply(crowd.Zara, "The first slot works for me.");
  await classifyReply(zara.messageId);
  const zaraProposal = await seedProposal(zara.recordId, crowd.Zara, "proposed");
  await draftReply(zara.recordId, zara.messageId);
  const zaraDraft = await latestDraft(zara.recordId);
  const zaraCall = callsFor(crowd.Zara)[0];
  const [zaraAfter] = await db.select().from(meetingProposals).where(eq(meetingProposals.id, zaraProposal.id));
  check("the agent sees the verified free slots with ids it can cite", (zaraCall?.record.calendar?.slots?.length ?? 0) === 1
    && zaraCall?.record.calendar?.request_id === zaraProposal.id && zaraCall.record.state.meeting_status === "slots_offered");
  check("a booking where booking is manual goes to a person and books nothing", zaraDraft?.status === "failed" && /not automatic/.test(zaraDraft.error ?? "")
    && zaraAfter?.status === "proposed", { status: zaraDraft?.status, error: zaraDraft?.error, proposal: zaraAfter?.status });

  // Kai: an invitation whose times have all passed is closed; the agent sees no meeting.
  const kai = await reply(crowd.Kai, "Sorry, I missed your times. Can we find another?");
  await classifyReply(kai.messageId);
  const past = { start: new Date(Date.now() - 2 * 86_400_000).toISOString(), end: new Date(Date.now() - 2 * 86_400_000 + 15 * 60_000).toISOString() };
  const kaiProposal = await seedProposal(kai.recordId, crowd.Kai, "proposed", { slots: [past] });
  await draftReply(kai.recordId, kai.messageId);
  const [kaiAfter] = await db.select().from(meetingProposals).where(eq(meetingProposals.id, kaiProposal.id));
  const kaiCall = callsFor(crowd.Kai)[0];
  check("an expired invitation is closed and shown as no meeting", kaiAfter?.status === "closed" && kaiCall?.record.state.meeting_status === "none"
    && kaiCall.record.state.meeting_expired === true && kaiCall.record.calendar === null, { proposal: kaiAfter?.status, meeting: kaiCall?.record.state.meeting_status });

  // Meera again, twice in a row: the older inbound never reaches the agent; the newer is answered once.
  const before = callsFor(crowd.Meera).length;
  const second = await reply(crowd.Meera, "Also, what does it cost?", "b");
  await classifyReply(second.messageId);
  const third = await reply(crowd.Meera, "Actually, ignore the cost question.", "c");
  const stale = await draftReply(second.recordId, second.messageId);
  await classifyReply(third.messageId);
  const [a, b] = await Promise.all([draftReply(third.recordId, third.messageId), draftReply(third.recordId, third.messageId)]);
  const forSecond = callsFor(crowd.Meera).filter((call) => call.record.inbound?.event_id === second.messageId).length;
  const forThird = callsFor(crowd.Meera).filter((call) => call.record.inbound?.event_id === third.messageId).length;
  const thirdDrafts = await db.select().from(crmDrafts).where(and(eq(crmDrafts.crmRecordId, third.recordId), eq(crmDrafts.replyForMessageId, third.messageId)));
  check("a superseded inbound is never answered", forSecond === 0 && (stale.error !== undefined || stale.draft === null || stale.job === null), stale.error);
  check("two drafting runs for one inbound store one draft from at most one agent run", thirdDrafts.filter((row) => row.status === "awaiting_review").length === 1
    && forThird <= 1 && callsFor(crowd.Meera).length - before === forThird, { forThird, drafts: thirdDrafts.map((row) => row.status), errors: [a.error, b.error] });
});

// --- Tenancy: another organization finds no V2 enrollment on the thread. ---
await runInOrganization(otherId, async () => {
  check("another organization cannot resolve this thread to an enrollment", (await v2ReplyScope(meeraId, meeraThread)) === null);
});

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);

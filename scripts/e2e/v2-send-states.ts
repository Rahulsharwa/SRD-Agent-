/**
 * V3 phase 6 proof: a V2 email's delivery states, on a disposable local
 * database with the model stubbed by synthetic outputs and a fake Gmail:
 *
 *   DATABASE_SSL=disable DATABASE_URL=postgres://…@127.0.0.1:…/<throwaway> \
 *     bun run --conditions=react-server scripts/e2e/v2-send-states.ts
 *
 *  S01  two schedulers on one due email: one provider call, one send.
 *  S02  a reply arriving while the follow-up is being written: nothing sent.
 *  S03  a send in flight: a second worker does not call the provider again.
 *  S04  a known rejection: retried with the same draft up to
 *       MAX_SEND_ATTEMPTS, never sent, then the lead fails; the writer is
 *       not asked again.
 *  F05  an earlier send without its message id: the follow-up is held for
 *       review instead of a fake "Re:".
 *  S05  an uncertain send (timeout): held as `uncertain`, never `sent`,
 *       never re-sent by the tick, the draft not marked sent.
 *
 * `sent` is written only after the provider accepted (outreach_send_attempts
 * outcome `accepted`); a thrown call never yields `sent`.
 */
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { firstTouchOutput, followUpOutput, openRouterStub, researchOutput, sequenceOutput } from "./v2/synthetic";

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
const { updateEmailitConsent } = await import("@/lib/outreach/emailit/campaign");
const { buildMailboxQueues } = await import("@/lib/outreach/buildQueue");
const { runSchedulerTick } = await import("@/lib/outreach/scheduler");
const { EmailSendError, MAX_SEND_ATTEMPTS } = await import("@/lib/outreach/sendErrors");
const { defaultContext } = await import("@/lib/outreach/v2/context");
const { emailDigest } = await import("@/lib/imported-leads/activity");
const { ingestInboundReply } = await import("@/lib/crm/conversations");
const { mailboxes, outreachEmailDrafts, outreachEmails, outreachLeads, outreachSendAttempts } = await import("@/lib/outreach/schema");
const { companies, people } = await import("@/lib/leads/schema");
const { leadResearch } = await import("@/lib/research/schema");

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`);
  if (!ok) failures += 1;
}

// --- The model, with a hook that runs once a given person's writer has answered (S02). ---
const calls: { agent: string; email: string | null }[] = [];
let afterWriter: { agent: string; email: string; run: () => Promise<void> } | null = null;
const stub = openRouterStub((agent, record) => agent === "v2Research" ? researchOutput(record) : agent === "v2FirstTouch" ? firstTouchOutput(record)
  : agent === "v2FollowUp" ? followUpOutput(record) : sequenceOutput(record),
(agent, record) => calls.push({ agent, email: record.person.email }));
globalThis.fetch = Object.assign(async (resource: RequestInfo | URL, init?: RequestInit) => {
  const response = await stub(resource, init);
  const last = calls.at(-1);
  if (afterWriter && last && last.agent === afterWriter.agent && last.email === afterWriter.email) {
    const hook = afterWriter;
    afterWriter = null;
    await hook.run();
  }
  return response;
}, stub);

// --- Gmail, faked per recipient: accept, reject (Gmail answered 400), time out, or wait for a signal. ---
type Behaviour = "accept" | "reject" | "timeout" | "block";
const behaviour = new Map<string, Behaviour>();
const provider: { to: string; subject: string }[] = [];
let releaseBlocked: () => void = () => undefined;
let blockedReached: () => void = () => undefined;
const run = randomUUID().slice(0, 8);
const send = async (email: { to: string[]; subject: string; threadId?: string }) => {
  const to = email.to[0]!;
  provider.push({ to, subject: email.subject });
  const mode = behaviour.get(to) ?? "accept";
  if (mode === "reject") throw new EmailSendError("send", Object.assign(new Error("Invalid To header"), { status: 400 }));
  if (mode === "timeout") throw new Error("socket hang up");
  if (mode === "block") {
    blockedReached();
    await new Promise<void>((resolve) => { releaseBlocked = resolve; });
  }
  const n = `${run}-${provider.length}`;
  return { id: `g${n}`, messageId: `<g${n}@v2.test>`, threadId: email.threadId ?? `thread-${n}` };
};
const callsTo = (email: string | null) => provider.filter((call) => call.to === email).length;

const allDays = { timezone: "UTC", days: Object.fromEntries(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
  .map((day) => [day, { enabled: true, from: "00:00", to: "23:59" }])) } as never;

const orgId = randomUUID();
const userId = randomUUID();
await db.execute(sql`insert into organizations (id, name, slug, created_at) values (${orgId}::uuid, 'Northwind Learning', ${`v2st-${orgId.slice(0, 8)}`}, now())`);
await db.execute(sql`insert into users (id, name, email, email_verified, created_at, updated_at) values (${userId}, 'Operator', ${`op-${orgId.slice(0, 8)}@example.test`}, true, now(), now())`);

await runInOrganization(orgId, async () => {
  await approveOrganizationProfile(blankProfile("Northwind Learning"), 0, userId);
  const [connection] = await db.insert(gridProviders).values({ organizationId: orgId, key: "ai-openrouter-fixture", name: "Fixture", enabled: true,
    config: { aiProviderKey: "openrouter", verification: { status: "verified" } } }).returning();
  await db.insert(gridProviderCredentials).values({ providerId: connection!.id, encryptedPayload: encryptIntegrationCredentials({ apiKey: "fixture-key" }) });
  await saveByokSettings({ connectionId: connection!.id, providers: ["openrouter"], modelsByProvider: { openrouter: ["fixture/model"] },
    defaultModel: { provider: "openrouter", modelId: "fixture/model" }, transcriptionModel: null, byokOnlyConfirmed: false });
  for (const agent of ["v2Research", "v2Sequence", "v2FirstTouch", "v2FollowUp"] as const) {
    await createPromptDraft(agent, 0, promptDraft.parse({ ...v2PackagePrompt(agent, "Northwind Learning"), summary: "V2 e2e" }), userId);
    await approvePromptVersion(agent, 1, userId);
    await publishPromptVersion(agent, 1, userId);
  }
  const [gmail] = await db.insert(mailboxes).values({ organizationId: orgId, status: "connected", emailAddress: `sender-${orgId.slice(0, 8)}@northwind.test`, workingHours: allDays }).returning();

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
  const names = ["Sol", "Rey", "Ina", "Kit", "Una"] as const;
  const crowd = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await person(name)] as const))) as Record<typeof names[number], Awaited<ReturnType<typeof person>>>;

  const brief = { objective: "Introduce the programme", audience: "Operations leaders", positioning: "Practical training", claims: "Only approved facts", instructions: "" };
  const campaign = await createCampaign({ name: "Delivery states", ai: { mode: "automatic" },
    context: { ...defaultContext("corporate", "UTC"), primaryOffering: "Operator training", objective: "Introduce the programme" } });
  const saved = await saveCampaignIntelligence(campaign.id, 0, { mode: "automatic", brief, steps: campaign.intelligence!.steps });
  await approveCampaignIntelligence(campaign.id, saved.revision, userId);
  await addPeopleToEmailCampaign(campaign.id, names.map((name) => crowd[name].id));
  for (const lead of await db.select().from(outreachLeads).where(eq(outreachLeads.campaignId, campaign.id))) {
    await updateEmailitConsent(campaign.id, lead.id, "Fixture opted in", userId);
  }
  await updateCampaignMailboxes(campaign.id, [gmail!.id]);
  await setCampaignStatus(campaign.id, "active", (await getCampaign(campaign.id))!);

  const free = () => db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, gmail!.id));
  const tick = async (rounds = 8) => {
    await free();
    await buildMailboxQueues({ organizationIds: [orgId] });
    for (let i = 0; i < rounds; i += 1) { await free(); await runSchedulerTick({ send }); }
  };
  const leadOf = async (personId: string) => (await db.select().from(outreachLeads).where(and(eq(outreachLeads.campaignId, campaign.id), eq(outreachLeads.personId, personId))))[0]!;
  const emailRow = async (leadId: string, step: number) => (await db.select().from(outreachEmails).where(and(eq(outreachEmails.leadId, leadId), eq(outreachEmails.stepNumber, step))))[0];
  const draftOf = async (leadId: string, step: number) => (await db.select().from(outreachEmailDrafts).where(and(eq(outreachEmailDrafts.leadId, leadId),
    eq(outreachEmailDrafts.step, step), sql`${outreachEmailDrafts.status} <> 'preview_only'`)))[0];
  const attemptsOf = async (emailId: string) => db.select().from(outreachSendAttempts).where(eq(outreachSendAttempts.emailId, emailId)).orderBy(outreachSendAttempts.attempt);

  // Sol, Rey and Una get their first email normally; Ina is rejected, Kit times out.
  behaviour.set(crowd.Ina.email!, "reject");
  behaviour.set(crowd.Kit.email!, "timeout");
  await tick();
  check("the accepted first emails went out once each", ["Sol", "Rey", "Una"].every((name) => callsTo(crowd[name as typeof names[number]].email) === 1),
    provider.map((call) => call.to));

  // --- S04: a known rejection. ---
  const ina = await leadOf(crowd.Ina.id);
  const inaEmail = await emailRow(ina.id, 1);
  const inaDraft = await draftOf(ina.id, 1);
  check("S04 a rejected send is failed, never sent, and the lead does not advance", inaEmail?.status === "failed" && inaEmail.sentAt === null
    && ina.currentStep === 0 && inaDraft?.status !== "sent", { email: inaEmail?.status, step: ina.currentStep, draft: inaDraft?.status });
  check("S04 it is retried with the same claim up to the limit, every attempt rejected", callsTo(crowd.Ina.email) === MAX_SEND_ATTEMPTS
    && (await attemptsOf(inaEmail!.id)).every((attempt) => attempt.outcome === "rejected"), { calls: callsTo(crowd.Ina.email) });
  check("S04 then the lead fails instead of looping", ina.sequenceStatus === "failed", ina.sequenceStatus);
  await tick();
  check("S04 nothing more is tried", callsTo(crowd.Ina.email) === MAX_SEND_ATTEMPTS);
  check("S04 the writer was not asked again", calls.filter((call) => call.agent === "v2FirstTouch" && call.email === crowd.Ina.email).length === 1);

  // --- S05: an uncertain send. ---
  const kit = await leadOf(crowd.Kit.id);
  const kitEmail = await emailRow(kit.id, 1);
  check("S05 a timed-out send is uncertain, never sent; the lead does not move", kitEmail?.status === "uncertain" && kitEmail.sentAt === null && kit.currentStep === 0
    && (await draftOf(kit.id, 1))?.status !== "sent", { email: kitEmail?.status, step: kit.currentStep });
  check("S05 its attempt is recorded as uncertain", (await attemptsOf(kitEmail!.id)).map((attempt) => attempt.outcome).join() === "uncertain");
  const kitCalls = callsTo(crowd.Kit.email);
  behaviour.set(crowd.Kit.email!, "accept");
  await tick();
  check("S05 the tick never calls the provider again for an uncertain send", callsTo(crowd.Kit.email) === kitCalls && (await emailRow(kit.id, 1))?.status === "uncertain");

  // Make one lead's follow-up due.
  const due = async (personId: string) => {
    const lead = await leadOf(personId);
    await db.update(outreachEmails).set({ sentAt: new Date(Date.now() - 4 * 86_400_000) }).where(eq(outreachEmails.leadId, lead.id));
    await db.update(outreachLeads).set({ nextSendAt: new Date(Date.now() - 60_000) }).where(eq(outreachLeads.id, lead.id));
    return lead;
  };

  // --- S01: two schedulers on one due follow-up. ---
  const sol = await due(crowd.Sol.id);
  await free();
  await buildMailboxQueues({ organizationIds: [orgId] });
  await Promise.all([runSchedulerTick({ send }), runSchedulerTick({ send }), runSchedulerTick({ send })]);
  for (let i = 0; i < 4; i += 1) { await free(); await runSchedulerTick({ send }); }
  check("S01 concurrent schedulers: one provider call, one sent FU1, the lead advanced once", callsTo(crowd.Sol.email) === 2
    && (await emailRow(sol.id, 2))?.status === "sent" && (await leadOf(crowd.Sol.id)).currentStep === 2, { calls: callsTo(crowd.Sol.email) });
  check("S01 the follow-up was written once", calls.filter((call) => call.agent === "v2FollowUp" && call.email === crowd.Sol.email).length === 1);

  // --- S02: a reply arrives while FU1 is being written. ---
  const rey = await due(crowd.Rey.id);
  const first = await emailRow(rey.id, 1);
  afterWriter = { agent: "v2FollowUp", email: crowd.Rey.email!, run: async () => {
    const messageId = `<rey-${run}@contoso.test>`;
    await ingestInboundReply({ personId: crowd.Rey.id, channel: "email", accountRef: gmail!.emailAddress, providerThreadId: first!.threadId!, providerContactId: crowd.Rey.email!,
      idempotencyKey: `rey-${run}`, providerMessageId: messageId, subject: `Re: ${first!.subject}`, bodyText: "Thanks, we are covered for this year.",
      sentAt: new Date(), raw: { messageId, from: crowd.Rey.email, to: [gmail!.emailAddress], cc: [] } as Record<string, unknown> });
  } };
  await tick();
  const reyAfter = await leadOf(crowd.Rey.id);
  check("S02 the writer ran, the reply landed during it, and FU1 was not sent", calls.some((call) => call.agent === "v2FollowUp" && call.email === crowd.Rey.email)
    && afterWriter === null && callsTo(crowd.Rey.email) === 1 && (await emailRow(rey.id, 2))?.status !== "sent",
  { calls: callsTo(crowd.Rey.email), fu1: (await emailRow(rey.id, 2))?.status, status: reyAfter.sequenceStatus });
  check("S02 the enrollment stopped on the reply", !["pending", "initial_sent", "in_follow_up"].includes(reyAfter.sequenceStatus), reyAfter.sequenceStatus);
  await tick();
  check("S02 later ticks send nothing to them", callsTo(crowd.Rey.email) === 1);

  // --- S03: a send in flight; a second worker runs meanwhile. ---
  const una = await due(crowd.Una.id);
  behaviour.set(crowd.Una.email!, "block");
  await free();
  await buildMailboxQueues({ organizationIds: [orgId] });
  const reached = new Promise<void>((resolve) => { blockedReached = resolve; });
  const inFlight = runSchedulerTick({ send });
  await reached;
  const inFlightRow = await emailRow(una.id, 2);
  check("S03 while the provider call is open the send is claimed, not sent", inFlightRow?.status === "scheduled", inFlightRow?.status);
  await free();
  await buildMailboxQueues({ organizationIds: [orgId] });
  await free();
  await runSchedulerTick({ send });
  check("S03 a second worker does not call the provider for it", callsTo(crowd.Una.email) === 2, callsTo(crowd.Una.email));
  releaseBlocked();
  await inFlight;
  await tick(3);
  check("S03 once the first call returns it is sent exactly once", (await emailRow(una.id, 2))?.status === "sent" && callsTo(crowd.Una.email) === 2
    && (await leadOf(crowd.Una.id)).currentStep === 2, { status: (await emailRow(una.id, 2))?.status, calls: callsTo(crowd.Una.email) });

  // --- F05: an earlier send without its message id: no fake "Re:", a person looks first. ---
  const solLead = await due(crowd.Sol.id);
  await db.update(outreachEmails).set({ messageId: null }).where(and(eq(outreachEmails.leadId, solLead.id), eq(outreachEmails.stepNumber, 1)));
  const solCalls = callsTo(crowd.Sol.email);
  const solWrites = calls.filter((call) => call.agent === "v2FollowUp" && call.email === crowd.Sol.email).length;
  await tick();
  const solAfter = await leadOf(crowd.Sol.id);
  check("F05 a broken thread holds the follow-up for review: nothing written or sent", callsTo(crowd.Sol.email) === solCalls && solAfter.holdReason === "needs_review"
    && calls.filter((call) => call.agent === "v2FollowUp" && call.email === crowd.Sol.email).length === solWrites, { hold: solAfter.holdReason, calls: callsTo(crowd.Sol.email) });

  // --- Delivery states: every `sent` row has an accepted attempt; nothing thrown is `sent`. ---
  const rows = await db.select({ id: outreachEmails.id, status: outreachEmails.status }).from(outreachEmails)
    .innerJoin(outreachLeads, eq(outreachLeads.id, outreachEmails.leadId)).where(eq(outreachLeads.campaignId, campaign.id));
  const outcomes = await Promise.all(rows.map(async (row) => ({ ...row, outcomes: (await attemptsOf(row.id)).map((attempt) => attempt.outcome) })));
  check("every sent email has an accepted provider attempt, and its last attempt was accepted", outcomes.filter((row) => row.status === "sent")
    .every((row) => row.outcomes.at(-1) === "accepted"), outcomes);
  check("no email whose provider call threw is sent", outcomes.filter((row) => row.outcomes.at(-1) === "uncertain" || row.outcomes.at(-1) === "rejected")
    .every((row) => row.status !== "sent"), outcomes);
});

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);

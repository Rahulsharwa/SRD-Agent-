/**
 * Agent 05, the Sequence writer, on a disposable local database with the
 * model stubbed by synthetic outputs and a fake Gmail transport:
 *
 *   DATABASE_SSL=disable DATABASE_URL=postgres://…@127.0.0.1:…/<throwaway> \
 *     bun run --conditions=react-server scripts/e2e/v2-sequence-writer.ts
 *
 * A manual-approval V2 campaign gets all five emails from one run, stored as
 * steps 1–5; thin research writes nothing and waits for a person; a rewrite
 * changes one email and keeps the other four; a follow-up claiming the lead
 * ignored an email is refused; approved pre-written follow-ups stay current
 * after the first touch is sent and go out on its thread. An automatic
 * campaign is written by Agent 05 too: starting it writes every lead's five
 * emails, a thin-research lead waits for a person while the others send on
 * their own, and a person with no research is researched once, first. No
 * Agent 02/03 request is ever made. Another organization sees none of it.
 */
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { openRouterStub, researchOutput, sequenceOutput } from "./v2/synthetic";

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
const { promptDraft, starterPrompt } = await import("@/lib/agent-prompts/config");
const { v2PackagePrompt } = await import("@/lib/agent-prompts/v2/agents");
const { approveOrganizationProfile } = await import("@/lib/organization-intelligence/store");
const { blankProfile } = await import("@/lib/organization-intelligence/profile");
const { createCampaign, getCampaign, setCampaignStatus, updateCampaignMailboxes } = await import("@/lib/outreach/campaigns");
const { approveCampaignIntelligence, saveCampaignIntelligence } = await import("@/lib/outreach/intelligence/strategy");
const { addPeopleToEmailCampaign } = await import("@/lib/leads/campaignAssignments");
const { updateEmailitConsent } = await import("@/lib/outreach/emailit/campaign");
const { buildMailboxQueues } = await import("@/lib/outreach/buildQueue");
const { runSchedulerTick } = await import("@/lib/outreach/scheduler");
const { generatePersonalized, personalizationContext } = await import("@/lib/outreach/intelligence/personalization");
const { processJob, startGenerationJob } = await import("@/lib/outreach/intelligence/jobs");
const { approveSequence, listSequenceLeads, sequencePreviewPayload } = await import("@/lib/outreach/intelligence/sequencePreview");
const { reviewCampaign } = await import("@/lib/outreach/intelligence/review");
const { defaultContext } = await import("@/lib/outreach/v2/context");
const { emailDigest } = await import("@/lib/imported-leads/activity");
const { mailboxes, outreachEmailDrafts, outreachEmails, outreachLeads, outreachMailboxQueue } = await import("@/lib/outreach/schema");
const { companies, people } = await import("@/lib/leads/schema");
const { leadResearch } = await import("@/lib/research/schema");

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`);
  if (!ok) failures += 1;
}
async function rejects(name: string, run: () => Promise<unknown>, pattern: RegExp) {
  try { await run(); check(name, false, "no error"); } catch (error) {
    const message = `${(error as Error).message} ${((error as Error).cause as Error | undefined)?.message ?? ""}`;
    check(name, pattern.test(message), message.slice(-240));
  }
}

const calls: { agent: string; email: string | null; rewrite: boolean }[] = [];
const thin = new Set<string>();
const claims = new Set<string>();
globalThis.fetch = openRouterStub((agent, record) => {
  if (agent === "v2Research") return researchOutput(record);
  return sequenceOutput(record, { thin: thin.has(record.person.email ?? ""), engagementClaim: claims.has(record.person.email ?? "") });
}, (agent, record) => calls.push({ agent, email: record.person.email, rewrite: "rewrite" in record }), (tool, payload) => {
  if (tool !== "submit_lead_research") return undefined;
  // The shared Lead research agent: a short grounded report on the first-party record.
  // The research request carries the person's name, not their address.
  researchCalls.push(JSON.stringify(payload).includes("Uma Tester") ? `uma-${run}@fabrikam.test` : "someone else");
  const none = { value: "Unknown", evidence: [], reason: "No signal in the sources." };
  return { summary: "Runs operations for a logistics company.", companyResearch: "A logistics company.", contactResearch: "Head of Operations.",
    salesIntelligence: "Operations training may fit.", icpFit: none, temperature: none, intent: none, buyingSignalQuote: "", confidence: "Medium",
    recommendedService: "Depot training", salesApproach: "Practical", emailAngle: "New depot staff", gaps: [], citedSources: [1],
    facts: [{ text: "Leads operations at a logistics company.", sources: [1] }] };
});
const researchCalls: string[] = [];

const run = randomUUID().slice(0, 8);
const sent: { to: string; subject: string; text: string; inReplyTo?: string; threadId?: string }[] = [];
const send = async (email: { to: string[]; subject: string; text: string; inReplyTo?: string; threadId?: string }) => {
  sent.push({ ...email, to: email.to[0]! });
  const n = `${run}-${sent.length}`;
  return { id: `g${n}`, messageId: `<g${n}@v2.test>`, threadId: email.threadId ?? `thread-${n}` };
};
const allDays = { timezone: "UTC", days: Object.fromEntries(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
  .map((day) => [day, { enabled: true, from: "00:00", to: "23:59" }])) } as never;

const orgId = randomUUID();
const otherId = randomUUID();
const userId = randomUUID();
for (const [id, name] of [[orgId, "Harbor Skills"], [otherId, "Other Org"]] as const) {
  await db.execute(sql`insert into organizations (id, name, slug, created_at) values (${id}::uuid, ${name}, ${`v2q-${id.slice(0, 8)}`}, now())`);
}
await db.execute(sql`insert into users (id, name, email, email_verified, created_at, updated_at) values (${userId}, 'Operator', ${`op-${orgId.slice(0, 8)}@example.test`}, true, now(), now())`);

let foreignLead = "";
let foreignCampaign = "";

await runInOrganization(orgId, async () => {
  await approveOrganizationProfile(blankProfile("Harbor Skills"), 0, userId);
  const [connection] = await db.insert(gridProviders).values({ organizationId: orgId, key: "ai-openrouter-fixture", name: "Fixture", enabled: true,
    config: { aiProviderKey: "openrouter", verification: { status: "verified" } } }).returning();
  await db.insert(gridProviderCredentials).values({ providerId: connection!.id, encryptedPayload: encryptIntegrationCredentials({ apiKey: "fixture-key" }) });
  await saveByokSettings({ connectionId: connection!.id, providers: ["openrouter"], modelsByProvider: { openrouter: ["fixture/model"] },
    defaultModel: { provider: "openrouter", modelId: "fixture/model" }, transcriptionModel: null, byokOnlyConfirmed: false });
  // Only what every new campaign uses: the email plan, the Sequence writer, and Lead research for a person with none.
  for (const agent of ["v2Research", "v2Sequence"] as const) {
    await createPromptDraft(agent, 0, promptDraft.parse({ ...v2PackagePrompt(agent, "Harbor Skills"), summary: "Agent 05 e2e" }), userId);
    await approvePromptVersion(agent, 1, userId);
    await publishPromptVersion(agent, 1, userId);
  }
  await createPromptDraft("research", 0, promptDraft.parse({ ...starterPrompt("research"), summary: "Lead research e2e" }), userId);
  await approvePromptVersion("research", 1, userId);
  await publishPromptVersion("research", 1, userId);
  const [gmail] = await db.insert(mailboxes).values({ organizationId: orgId, status: "connected", emailAddress: `sender-${orgId.slice(0, 8)}@harbor.test`, workingHours: allDays }).returning();

  const person = async (first: string) => {
    const email = `${first.toLowerCase()}-${run}@fabrikam.test`;
    const [company] = await db.insert(companies).values({ organizationId: orgId, name: `${first} Logistics`, domain: `${first.toLowerCase()}-${run}.test`, source: "manual" }).returning();
    const [row] = await db.insert(people).values({ organizationId: orgId, source: "fixture", email, firstName: first, lastName: "Tester",
      fullName: `${first} Tester`, title: "Head of Operations", companyId: company!.id }).returning();
    await db.insert(leadResearch).values({ organizationId: orgId, subjectKey: `person:${row!.id}`, personId: row!.id, origin: "agent", status: "complete",
      facts: [{ id: "fact-depot", text: `${first}'s team opened a new depot.`, sources: [], grounded: true }], verification: "verified", digest: `d-${row!.id}`,
      emailDigest: emailDigest(email), emailStatus: "Verified", researchedAt: new Date(), expiresAt: new Date(Date.now() + 30 * 86_400_000) });
    return row!;
  };
  const [lina, omar, pia, rui] = [await person("Lina"), await person("Omar"), await person("Pia"), await person("Rui")];
  thin.add(omar.email!);
  claims.add(pia.email!);

  const brief = { objective: "Introduce the programme", audience: "Operations leaders", positioning: "Practical training", claims: "Only approved facts", instructions: "" };
  const campaign = await createCampaign({ name: "Manual corporate", ai: { mode: "manual" },
    context: { ...defaultContext("corporate", "UTC"), primaryOffering: "Depot training", objective: "Introduce the programme" } });
  const saved = await saveCampaignIntelligence(campaign.id, 0, { mode: "manual", brief, steps: campaign.intelligence!.steps });
  await approveCampaignIntelligence(campaign.id, saved.revision, userId);
  await addPeopleToEmailCampaign(campaign.id, [lina.id, omar.id, pia.id, rui.id]);
  for (const lead of await db.select().from(outreachLeads).where(eq(outreachLeads.campaignId, campaign.id))) {
    await updateEmailitConsent(campaign.id, lead.id, "Fixture opted in", userId);
  }
  await updateCampaignMailboxes(campaign.id, [gmail!.id]);
  const leadOf = async (personId: string) =>
    (await db.select().from(outreachLeads).where(and(eq(outreachLeads.campaignId, campaign.id), eq(outreachLeads.personId, personId))))[0]!;
  const drafts = async (leadId: string) => db.select().from(outreachEmailDrafts)
    .where(and(eq(outreachEmailDrafts.leadId, leadId), sql`${outreachEmailDrafts.step} >= 1`, sql`${outreachEmailDrafts.status} in ('ready', 'approved', 'needs_review', 'sent')`))
    .orderBy(outreachEmailDrafts.step);
  const write = async (leadId: string, step: number, force = false, instruction: string | null = null) =>
    generatePersonalized(await personalizationContext(campaign.id, leadId, step), "all", "Harbor Skills", AbortSignal.timeout(20_000), force, instruction);

  // --- One run writes all five. ---
  const linaLead = await leadOf(lina.id);
  const context = await personalizationContext(campaign.id, linaLead.id, 1);
  check("a manual V2 campaign is written by Agent 05", context.writer === "v2Sequence" && context.ready, { writer: context.writer, ready: context.ready });
  await write(linaLead.id, 1);
  const written = await drafts(linaLead.id);
  const sequenceCalls = calls.filter((call) => call.agent === "v2Sequence" && call.email === lina.email);
  check("one model request wrote steps 1–5", sequenceCalls.length === 1 && written.map((row) => row.step).join() === "1,2,3,4,5", written.map((row) => [row.step, row.status]));
  check("every email waits for a person, marked as Agent 05's", written.every((row) => row.status === "ready" && row.agent === "v2Sequence"));
  const angles = written.map((row) => (row.agentOutput as { sequence?: { angle?: string } })?.sequence?.angle);
  check("each email has its own angle, in order", angles.join() === "opportunity,practical_idea,proof,objection,respectful_close", angles);
  check("follow-ups reply on the first email's subject", written.slice(1).every((row) => row.subject === `Re: ${written[0]!.subject}`));
  check("the technique audit is kept per email, never the model's HTML", written.every((row) => {
    const output = row.agentOutput as { history_draft?: { Body_HTML?: unknown }; sales_intelligence?: { techniques_used?: unknown[] } };
    return typeof output.history_draft?.Body_HTML === "object" && (output.sales_intelligence?.techniques_used?.length ?? 0) > 0;
  }));
  await write(linaLead.id, 3);
  check("asking for another step does not call the model again", calls.filter((call) => call.agent === "v2Sequence" && call.email === lina.email).length === 1);

  // --- Thin research: nothing written, a person decides, not retried. ---
  const omarLead = await leadOf(omar.id);
  await rejects("thin research writes nothing and holds the lead", () => write(omarLead.id, 1), /held this lead \(human_review: RESEARCH_TOO_THIN\)/);
  check("no email exists for the held lead", (await drafts(omarLead.id)).length === 0);
  await rejects("a later step is held too, without another model run", () => write(omarLead.id, 2), /held this lead/);
  check("the held lead was asked once", calls.filter((call) => call.agent === "v2Sequence" && call.email === omar.email).length === 1);

  // --- A follow-up that says the lead ignored an email is refused. ---
  const piaLead = await leadOf(pia.id);
  await rejects("a sequence that says the lead missed an email is refused", () => write(piaLead.id, 1), /.+/);
  check("nothing is stored for the refused sequence", (await drafts(piaLead.id)).length === 0);

  // --- Rewrite one email with an instruction; the other four stay. ---
  await write(linaLead.id, 3, true, "Make it about one depot only.");
  const after = await drafts(linaLead.id);
  const lastCall = calls.at(-1);
  check("the rewrite was one Agent 05 request with the other emails as context", lastCall?.agent === "v2Sequence" && lastCall.rewrite);
  check("only email 3 changed", after.length === 5 && after.filter((row) => row.step !== 3).every((row) => written.some((before) => before.id === row.id))
    && after.find((row) => row.step === 3)!.id !== written.find((row) => row.step === 3)!.id && Boolean(after.find((row) => row.step === 3)!.body?.includes("Rewritten as asked")),
  after.map((row) => [row.step, row.id === written.find((before) => before.step === row.step)?.id]));

  // --- Preview by lead: five marks and one status per lead; the lead's page; one approval for all five. ---
  const listed = await listSequenceLeads(campaign.id, { status: "all", q: "", page: 1 });
  const status = (personId: string, rows = listed.rows) => rows.find((row) => row.email === [lina, omar, pia].find((item) => item.id === personId)?.email);
  check("the list shows five marks per lead", status(lina.id)?.marks.join() === "ready,ready,ready,ready,ready", status(lina.id)?.marks);
  check("a written lead needs review, a held lead needs review with nothing written, a refused one is a problem",
    status(lina.id)?.status === "needs_review" && status(omar.id)?.status === "needs_review" && status(omar.id)?.marks[0] === "held"
    && status(pia.id)?.status === "problem", listed.rows.map((row) => [row.email, row.status, row.marks[0]]));
  const filtered = await listSequenceLeads(campaign.id, { status: "problem", q: "", page: 1 });
  check("the status filter and counts agree", filtered.rows.length === 1 && listed.counts.problem === 1 && listed.counts.needs_review === 2 && !listed.allApproved, listed.counts);
  const page = await sequencePreviewPayload(campaign.id, linaLead.id);
  const planned = page.emails.map((email) => email.plannedAt);
  const gaps = planned.slice(1).map((at, index) => Math.round((Date.parse(at!) - Date.parse(planned[index]!)) / 86_400_000));
  check("the lead's page has five emails with planned dates on the Corporate schedule (days 0/3/7/12/18)", page.emails.length === 5
    && planned.every(Boolean) && gaps.join() === "3,4,5,6" && new Date(planned[0]!).getUTCHours() === 9, { planned, gaps });
  check("each email explains itself", page.emails.every((email) => (email.why?.techniques.length ?? 0) > 0 && email.angle.length > 0));
  await rejects("approving a lead with nothing written is refused", () => approveSequence(campaign.id, omarLead.id, userId), /Write emails 1, 2, 3, 4, 5 before approving/);
  const approval = await approveSequence(campaign.id, linaLead.id, userId);
  check("one approval covers all five", approval.applied === 5 && approval.total === 5, approval);
  const afterApproval = await listSequenceLeads(campaign.id, { status: "all", q: "", page: 1 });
  check("the lead is approved, five green marks", status(lina.id, afterApproval.rows)?.status === "approved"
    && Boolean(status(lina.id, afterApproval.rows)?.marks.every((mark) => mark === "approved")));

  // --- Start sending: the launch checks name this campaign's own agents; first emails queue in approval order. ---
  const gate = await reviewCampaign(campaign.id);
  check("the launch checks pass with Research and the Sequence writer published (no Outreach prompt needed)",
    !gate.blockers.some((blocker) => /agent prompts/i.test(blocker)), gate.blockers);
  const ruiLead = await leadOf(rui.id);
  await write(ruiLead.id, 1);
  await approveSequence(campaign.id, ruiLead.id, userId);
  // Lina joined first, but her first email is approved after Rui's.
  await db.update(outreachEmailDrafts).set({ approvedAt: new Date(Date.now() + 60_000) })
    .where(and(eq(outreachEmailDrafts.leadId, linaLead.id), eq(outreachEmailDrafts.step, 1)));
  await setCampaignStatus(campaign.id, "paused");
  await db.update(outreachLeads).set({ sequenceStatus: "sequence_completed" }).where(and(eq(outreachLeads.campaignId, campaign.id),
    sql`${outreachLeads.id} not in (${linaLead.id}, ${ruiLead.id})`));
  await setCampaignStatus(campaign.id, "active", (await getCampaign(campaign.id))!);
  await buildMailboxQueues({ organizationIds: [orgId] });
  const queue = await db.select().from(outreachMailboxQueue).where(eq(outreachMailboxQueue.mailboxId, gmail!.id)).orderBy(outreachMailboxQueue.position);
  check("first emails queue in the order they were approved, not the order leads joined", queue.map((row) => row.leadId).join() === `${ruiLead.id},${linaLead.id}`,
    queue.map((row) => row.leadId === ruiLead.id ? "rui" : row.leadId === linaLead.id ? "lina" : row.leadId));
  // Two workers at once: one mailbox sends one email.
  await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, gmail!.id));
  const before = sent.length;
  await Promise.all([runSchedulerTick({ send }), runSchedulerTick({ send })]);
  const [paced] = await db.select().from(mailboxes).where(eq(mailboxes.id, gmail!.id));
  check("two send workers at once send one email from the mailbox", sent.length === before + 1 && sent.at(-1)!.to === rui.email, sent.slice(before).map((email) => email.to));
  check("and the mailbox waits before its next one", Boolean(paced?.nextEmailTime && paced.nextEmailTime.getTime() > Date.now() + 5_000));
  await db.update(outreachLeads).set({ sequenceStatus: "sequence_completed" }).where(eq(outreachLeads.id, ruiLead.id));
  const tick = async () => {
    await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, gmail!.id));
    await buildMailboxQueues({ organizationIds: [orgId] });
    for (let i = 0; i < 6; i += 1) {
      await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, gmail!.id));
      await runSchedulerTick({ send });
    }
  };
  await tick();
  const firstSent = sent.filter((email) => email.to === lina.email);
  check("the approved first email went out once", firstSent.length === 1 && firstSent[0]!.subject === written[0]!.subject, firstSent.map((email) => email.subject));
  const step2 = await personalizationContext(campaign.id, linaLead.id, 2);
  check("the approved follow-up is still current after the first send", step2.draft?.id === written[1]!.id && step2.draft?.status === "approved",
    { draft: step2.draft?.id, status: step2.draft?.status, stale: step2.stale });
  await db.update(outreachEmails).set({ sentAt: new Date(Date.now() - 4 * 86_400_000) }).where(eq(outreachEmails.leadId, linaLead.id));
  await db.update(outreachLeads).set({ nextSendAt: new Date(Date.now() - 60_000) }).where(eq(outreachLeads.id, linaLead.id));
  await tick();
  const [first] = await db.select().from(outreachEmails).where(and(eq(outreachEmails.leadId, linaLead.id), eq(outreachEmails.stepNumber, 1)));
  const followUp = sent.filter((email) => email.to === lina.email)[1];
  check("the pre-written follow-up went out as approved, on the first email's thread", Boolean(followUp) && followUp!.text.includes("One practical idea")
    && followUp!.subject === `Re: ${written[0]!.subject}` && followUp!.inReplyTo === first?.messageId && followUp!.threadId === first?.threadId,
  followUp && { subject: followUp.subject, inReplyTo: followUp.inReplyTo });
  check("no Agent 02/03 request was ever made for the manual campaign", !calls.some((call) => call.agent === "v2FirstTouch" || call.agent === "v2FollowUp"));

  // --- An automatic V2 campaign: Agent 05 writes everything when it starts; nothing waits for approval. ---
  const automatic = await createCampaign({ name: "Automatic corporate", ai: { mode: "automatic" },
    context: { ...defaultContext("corporate", "UTC"), primaryOffering: "Depot training", objective: "Introduce" } });
  const savedAuto = await saveCampaignIntelligence(automatic.id, 0, { mode: "automatic", brief, steps: automatic.intelligence!.steps });
  await approveCampaignIntelligence(automatic.id, savedAuto.revision, userId);
  const [rafi, tess] = [await person("Rafi"), await person("Tess")];
  thin.add(tess.email!);
  // Uma has never been researched: no report on the person.
  const umaEmail = `uma-${run}@fabrikam.test`;
  const [umaCompany] = await db.insert(companies).values({ organizationId: orgId, name: "Uma Freight", domain: `uma-${run}.test`, source: "manual" }).returning();
  const [uma] = await db.insert(people).values({ organizationId: orgId, source: "fixture", email: umaEmail, firstName: "Uma", lastName: "Tester",
    fullName: "Uma Tester", title: "Operations Director", companyId: umaCompany!.id }).returning();
  await addPeopleToEmailCampaign(automatic.id, [rafi.id, tess.id, uma!.id]);
  for (const lead of await db.select().from(outreachLeads).where(eq(outreachLeads.campaignId, automatic.id))) {
    await updateEmailitConsent(automatic.id, lead.id, "Fixture opted in", userId);
  }
  await updateCampaignMailboxes(automatic.id, [gmail!.id]);
  const autoLead = async (personId: string) =>
    (await db.select().from(outreachLeads).where(and(eq(outreachLeads.campaignId, automatic.id), eq(outreachLeads.personId, personId))))[0]!;
  const [rafiLead, tessLead, umaLead] = [await autoLead(rafi.id), await autoLead(tess.id), await autoLead(uma!.id)];
  const autoContext = await personalizationContext(automatic.id, rafiLead.id, 2);
  check("an automatic campaign is written by Agent 05 too (no First touch / Follow-up prompt published)",
    autoContext.writer === "v2Sequence" && autoContext.ready, { writer: autoContext.writer, ready: autoContext.ready });
  const autoGate = await reviewCampaign(automatic.id);
  check("its launch checks need only the email plan and the Sequence writer", !autoGate.blockers.some((blocker) => /agent prompts|model/i.test(blocker)), autoGate.blockers);

  // "Start sending" writes every lead's five emails in the background (the route starts this job).
  const job = await startGenerationJob(automatic.id, { kind: "generate", steps: [1], createdBy: userId, organizationName: "Harbor Skills" });
  await processJob(job.id);
  const rafiDrafts = await drafts(rafiLead.id);
  check("a researched lead gets all five emails from one Agent 05 run", rafiDrafts.map((row) => row.step).join() === "1,2,3,4,5"
    && calls.filter((call) => call.agent === "v2Sequence" && call.email === rafi.email).length === 1, rafiDrafts.map((row) => [row.step, row.status]));
  check("in automatic mode they are ready to send without a person", rafiDrafts.every((row) => row.status === "ready" && row.agent === "v2Sequence"),
    rafiDrafts.map((row) => row.status));
  const [tessItem] = await db.execute<{ status: string; error: string | null }>(sql`select status, last_error as error from outreach_generation_job_items where job_id = ${job.id} and lead_id = ${tessLead.id}`);
  check("thin research: nothing is written and the lead waits for a person", (await drafts(tessLead.id)).length === 0 && tessItem?.status === "review", tessItem);
  check("a person with no research is researched first, once, and kept on the person",
    researchCalls.filter((email) => email === umaEmail).length === 1
    && (await db.select().from(leadResearch).where(eq(leadResearch.personId, uma!.id))).length === 1, researchCalls);
  check("the researched person is then planned and written (a preview until their address is verified)",
    calls.some((call) => call.agent === "v2Research" && call.email === umaEmail) && calls.some((call) => call.agent === "v2Sequence" && call.email === umaEmail));
  check("nobody with a research report was researched again", !researchCalls.some((email) => email !== umaEmail), researchCalls);
  const researchJob = await startGenerationJob(automatic.id, { kind: "research", createdBy: userId, organizationName: "Harbor Skills" });
  await processJob(researchJob.id);
  check("a research run over the campaign researches nobody twice", researchCalls.length === 1, researchCalls);

  // Sending: Rafi's first email goes out unapproved; Tess is held; the pre-written follow-up follows on its date.
  await setCampaignStatus(campaign.id, "paused");
  await setCampaignStatus(automatic.id, "active", (await getCampaign(automatic.id))!);
  await db.update(outreachLeads).set({ sequenceStatus: "sequence_completed" }).where(eq(outreachLeads.id, umaLead.id));
  const autoTick = async () => {
    await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, gmail!.id));
    await buildMailboxQueues({ organizationIds: [orgId] });
    for (let i = 0; i < 6; i += 1) {
      await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, gmail!.id));
      await runSchedulerTick({ send });
    }
  };
  await autoTick();
  const toRafi = () => sent.filter((email) => email.to === rafi.email);
  check("the automatic first email went out without approval, as written", toRafi().length === 1 && toRafi()[0]!.subject === rafiDrafts[0]!.subject,
    toRafi().map((email) => email.subject));
  const [tessState] = await db.select().from(outreachLeads).where(eq(outreachLeads.id, tessLead.id));
  check("the held lead is not sent anything and is marked for review", !sent.some((email) => email.to === tess.email) && tessState?.holdReason === "needs_review",
    { hold: tessState?.holdReason });
  await db.update(outreachEmails).set({ sentAt: new Date(Date.now() - 4 * 86_400_000) }).where(eq(outreachEmails.leadId, rafiLead.id));
  await db.update(outreachLeads).set({ nextSendAt: new Date(Date.now() - 60_000) }).where(eq(outreachLeads.id, rafiLead.id));
  await autoTick();
  check("its pre-written follow-up went out on its date, on the first email's thread", toRafi().length === 2
    && toRafi()[1]!.subject === `Re: ${rafiDrafts[0]!.subject}` && toRafi()[1]!.text.includes("One practical idea"), toRafi().map((email) => email.subject));
  check("no Agent 02/03 request was ever made", !calls.some((call) => call.agent === "v2FirstTouch" || call.agent === "v2FollowUp"));

  // --- One contact outside any campaign (Imported Leads preview, Initial Outreach composer): the same writer, in preview. ---
  const { writeContactSequence } = await import("@/lib/outreach/v2/contactSequence.server");
  const contactInput = { key: `baserow:fixture:${run}`, organizationName: "Harbor Skills",
    person: { fullName: "Ivy Contact", title: "Head of Learning", email: null }, company: { name: "Contoso Freight", domain: "contoso.test" },
    facts: [{ id: "research-1", text: "Research Summary: Leads training for new depot staff at a logistics company." }],
    factsVerified: true, signal: new AbortController().signal };
  const callsBefore = calls.length;
  const contactEmails = await writeContactSequence(contactInput);
  check("a contact gets five emails, in order, from one Sequence writer run", contactEmails.length === 5
    && contactEmails.map((email) => email.step).join() === "1,2,3,4,5" && calls.length === callsBefore + 1 && calls.at(-1)?.agent === "v2Sequence",
    contactEmails.map((email) => `${email.step}:${email.angle}`));
  check("the contact's follow-ups name an angle and the first email says why this person", contactEmails.every((email) => email.angle)
    && contactEmails[0]!.subject.length > 0, contactEmails[0]);
  thin.add("");
  await rejects("thin research about a contact writes nothing and says what to do", () => writeContactSequence(contactInput), /did not write this sequence.*Add more research/);
  thin.delete("");

  foreignLead = linaLead.id;
  foreignCampaign = campaign.id;
});

await runInOrganization(otherId, async () => {
  await rejects("another organization cannot open the enrollment", () => personalizationContext(foreignCampaign, foreignLead, 1), /unavailable/);
  const visible = await db.select().from(outreachEmailDrafts).where(sql`${outreachEmailDrafts.organizationId} = ${otherId}`);
  check("another organization has no drafts", visible.length === 0);
});

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);

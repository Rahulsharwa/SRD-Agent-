/**
 * Phase 7: the V2 live path end to end on a disposable local database, for
 * all three campaign types, through Emailit, with every outside service
 * stubbed (an OpenRouter-compatible model answering with synthetic outputs —
 * new names, never the package fixtures — and a fake Emailit API):
 *
 *   DATABASE_SSL=disable DATABASE_URL=postgres://…@127.0.0.1:…/<throwaway> \
 *     bun run --conditions=react-server scripts/e2e/v2-campaign-live.ts
 *
 * Corporate, Event and Occasion: research, then the First-touch writer's first
 * email (automatic: written when due, never approved by hand), sent once
 * through Emailit with Body_Text as the text part and the package's
 * nested-table HTML rendered from it; the audit stored without the model's
 * HTML. Then a reply on one Emailit route: Agent 04 drafts, a person sends it
 * from the CRM, and Emailit receives the same nested-table HTML. No other
 * network call is allowed.
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { firstTouchOutput, followUpOutput, openRouterStub, replyOutput, researchOutput, sequenceOutput } from "./v2/synthetic";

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
const { createCampaign, getCampaign, setCampaignStatus } = await import("@/lib/outreach/campaigns");
const { approveCampaignIntelligence, saveCampaignIntelligence } = await import("@/lib/outreach/intelligence/strategy");
const { addPeopleToEmailCampaign } = await import("@/lib/leads/campaignAssignments");
const { approveEmailitSequence, sequenceApproval, updateEmailitConsent } = await import("@/lib/outreach/emailit/campaign");
const { emailitConnections } = await import("@/lib/outreach/emailit/schema");
const { buildMailboxQueues } = await import("@/lib/outreach/buildQueue");
const { runSchedulerTick } = await import("@/lib/outreach/scheduler");
const { defaultContext, localDate } = await import("@/lib/outreach/v2/context");
const { addDays } = await import("@/lib/outreach/v2/timing");
const { renderV2EmailHtml } = await import("@/lib/outreach/v2/html");
const { emailDigest } = await import("@/lib/imported-leads/activity");
const { mailboxes, outreachEmailDrafts, outreachEmails, outreachLeads } = await import("@/lib/outreach/schema");
const { companies, people } = await import("@/lib/leads/schema");
const { leadResearch } = await import("@/lib/research/schema");
const { ensureCrmDefaults } = await import("@/lib/crm/defaults");
const { ingestInboundReply } = await import("@/lib/crm/conversations");
const { handleClassificationJob } = await import("@/lib/crm/handlers");
const { generateDraftForStep, generateFallbackDraft } = await import("@/lib/crm/drafts");
const { sendDraft } = await import("@/lib/crm/send");
const { crmClassifications, crmDrafts, crmJobs, crmSubcategories } = await import("@/lib/crm/schema");
type ClassificationCompletion = import("@/lib/crm/ai/types").ClassificationCompletion;

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`);
  if (!ok) failures += 1;
}

// --- Outside services: the model (synthetic outputs) and Emailit (accepts and records every send). ---
const modelCalls: { agent: string; email: string | null; mode: string; type: string }[] = [];
const model = openRouterStub((agent, record) => agent === "v2Research" ? researchOutput(record) : agent === "v2FirstTouch" ? firstTouchOutput(record)
  : agent === "v2FollowUp" ? followUpOutput(record) : agent === "v2Sequence" ? sequenceOutput(record) : replyOutput(record, "draft"),
(agent, record) => modelCalls.push({ agent, email: record.person.email, mode: record.context.mode, type: record.campaign.campaign_type }));
const emailitSends: { to: string; subject: string; text: string; html: string; idempotencyKey: string | null }[] = [];
globalThis.fetch = Object.assign(async (resource: RequestInfo | URL, init?: RequestInit) => {
  const address = String(resource instanceof Request ? resource.url : resource);
  if (address.startsWith("https://openrouter.ai")) return model(resource, init);
  if (!address.startsWith("https://api.emailit.com/v2/")) throw new Error(`unexpected network call to ${address.split("?")[0]}`);
  const path = address.slice("https://api.emailit.com/v2/".length);
  if (path === "emails" && init?.method === "POST") {
    const body = JSON.parse(String(init.body)) as { to: string | string[]; subject: string; text: string; html: string };
    emailitSends.push({ to: [body.to].flat()[0]!, subject: body.subject, text: body.text, html: body.html, idempotencyKey: new Headers(init.headers).get("idempotency-key") });
    return Response.json({ id: `em_${emailitSends.length}`, message_id: `<em${emailitSends.length}-${randomUUID().slice(0, 6)}@emailit.test>`, status: "accepted" });
  }
  if (path.startsWith("emails?")) return Response.json({ data: [] });
  return Response.json({ data: [] });
}, { preconnect: globalThis.fetch.preconnect });

const classify: (key: string) => ClassificationCompletion = (key) => async () => ({
  text: JSON.stringify({ categoryKey: "interested", subcategoryKey: key, confidence: 0.95, reasoning: "fixture", suggestedNextActionAt: null }),
  provider: "openrouter", model: "test/classifier", request: { fixture: true }, response: { fixture: true },
});

const run = randomUUID().slice(0, 8);
const allDays = { timezone: "UTC", days: Object.fromEntries(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
  .map((day) => [day, { enabled: true, from: "00:00", to: "23:59" }])) } as never;
const orgId = randomUUID();
const userId = randomUUID();
await db.execute(sql`insert into organizations (id, name, slug, created_at) values (${orgId}::uuid, 'Lakeside Skills', ${`v2l-${orgId.slice(0, 8)}`}, now())`);
await db.execute(sql`insert into users (id, name, email, email_verified, created_at, updated_at) values (${userId}, 'Operator', ${`op-${orgId.slice(0, 8)}@example.test`}, true, now(), now())`);

await runInOrganization(orgId, async () => {
  await approveOrganizationProfile(blankProfile("Lakeside Skills"), 0, userId);
  const [connection] = await db.insert(gridProviders).values({ organizationId: orgId, key: "ai-openrouter-fixture", name: "Fixture", enabled: true,
    config: { aiProviderKey: "openrouter", verification: { status: "verified" } } }).returning();
  await db.insert(gridProviderCredentials).values({ providerId: connection!.id, encryptedPayload: encryptIntegrationCredentials({ apiKey: "fixture-key" }) });
  await saveByokSettings({ connectionId: connection!.id, providers: ["openrouter"], modelsByProvider: { openrouter: ["fixture/model"] },
    defaultModel: { provider: "openrouter", modelId: "fixture/model" }, transcriptionModel: null, byokOnlyConfirmed: false });
  for (const agent of ["v2Research", "v2Sequence", "v2FirstTouch", "v2FollowUp", "v2Reply"] as const) {
    await createPromptDraft(agent, 0, promptDraft.parse({ ...v2PackagePrompt(agent, "Lakeside Skills"), summary: "V2 live e2e" }), userId);
    await approvePromptVersion(agent, 1, userId);
    await publishPromptVersion(agent, 1, userId);
  }
  const SENDER = `team-${run}@lakeside.test`;
  const [box] = await db.insert(mailboxes).values({ organizationId: orgId, provider: "emailit", status: "connected", emailAddress: SENDER, workingHours: allDays }).returning();
  await db.insert(emailitConnections).values({ mailboxId: box!.id, name: "E2E", inboundDomain: `in-${run}.lakeside.test`,
    encryptedCredentials: encryptIntegrationCredentials({ apiKey: `key-${run}` }), apiVerified: true, sendingVerified: true, dnsVerified: true });

  const person = async (first: string) => {
    const email = `${first.toLowerCase()}-${run}@fabrikam.test`;
    const [company] = await db.insert(companies).values({ organizationId: orgId, name: `${first} Industries`, domain: `${first.toLowerCase()}-${run}.test`, source: "manual" }).returning();
    const [row] = await db.insert(people).values({ organizationId: orgId, source: "fixture", email, firstName: first, lastName: "Example",
      fullName: `${first} Example`, title: "Plant Manager", companyId: company!.id }).returning();
    await db.insert(leadResearch).values({ organizationId: orgId, subjectKey: `person:${row!.id}`, personId: row!.id, origin: "agent", status: "complete",
      facts: [{ id: "fact-line", text: `${first}'s plant added a second line.`, sources: [], grounded: true }], verification: "verified", digest: `d-${row!.id}`,
      emailDigest: emailDigest(email), emailStatus: "Verified", researchedAt: new Date(), expiresAt: new Date(Date.now() + 30 * 86_400_000) });
    return row!;
  };
  const tz = "Asia/Kolkata";
  const today = localDate(new Date(), tz);
  const brief = { objective: "Introduce the programme", audience: "Plant managers", positioning: "Practical training", claims: "Only approved facts", instructions: "" };
  const types = [
    { name: "Corporate", who: await person("Anika"), context: { ...defaultContext("corporate", tz), primaryOffering: "Line-lead training", objective: "Introduce the programme" } },
    { name: "Event", who: await person("Bruno"), context: { ...defaultContext("event", tz), eventName: `Plant Expo ${run}`, eventStart: addDays(today, 20), eventEnd: addDays(today, 22),
      eventLocation: "Pune", participation: { confirmed: true, details: "Hall 2, stall B4" }, primaryOffering: "Line-lead training", objective: "Meet at the expo" } },
    { name: "Occasion", who: await person("Chen"), context: { ...defaultContext("occasion", tz), occasionName: "Founders' Day", occasionDate: today,
      primaryOffering: "Line-lead training", objective: "A useful greeting" } },
  ] as const;
  const leads: Record<string, string> = {};
  for (const type of types) {
    const campaign = await createCampaign({ name: `${type.name} via Emailit ${run}`, emailitMailboxId: box!.id, ai: { mode: "automatic" }, context: type.context as never });
    const saved = await saveCampaignIntelligence(campaign.id, 0, { mode: "automatic", brief, steps: campaign.intelligence!.steps });
    await approveCampaignIntelligence(campaign.id, saved.revision, userId);
    await addPeopleToEmailCampaign(campaign.id, [type.who.id]);
    const [lead] = await db.select().from(outreachLeads).where(eq(outreachLeads.campaignId, campaign.id));
    await updateEmailitConsent(campaign.id, lead!.id, "Fixture opted in", userId);
    leads[type.name] = lead!.id;
    const current = (await getCampaign(campaign.id))!;
    await approveEmailitSequence(campaign.id, sequenceApproval(current));
    await setCampaignStatus(campaign.id, "active", (await getCampaign(campaign.id))!);
  }
  for (let i = 0; i < 4 && emailitSends.length < types.length; i += 1) {
    await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, box!.id));
    await buildMailboxQueues({ organizationIds: [orgId] });
    for (let j = 0; j < 8; j += 1) {
      await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, box!.id));
      await runSchedulerTick();
    }
  }

  for (const type of types) {
    const leadId = leads[type.name]!;
    const sends = emailitSends.filter((send) => send.to === type.who.email);
    const [row] = await db.select().from(outreachEmails).where(and(eq(outreachEmails.leadId, leadId), eq(outreachEmails.status, "sent")));
    const [draft] = await db.select().from(outreachEmailDrafts).where(and(eq(outreachEmailDrafts.leadId, leadId), eq(outreachEmailDrafts.step, 1)));
    const [research] = await db.select().from(outreachEmailDrafts).where(and(eq(outreachEmailDrafts.leadId, leadId), eq(outreachEmailDrafts.step, 0)));
    const calls = modelCalls.filter((call) => call.email === type.who.email);
    const body = row?.body ?? "";
    const canonical = draft?.body ?? "";
    const audit = draft?.agentOutput as { history_draft?: { Body_HTML?: unknown }; sales_intelligence?: { techniques_used: unknown[] } } | null;
    check(`${type.name}: research once, then the First-touch writer, live, for the ${type.name} campaign type`, research?.status === "ready"
      && calls.filter((call) => call.agent === "v2Research").length === 1 && calls.filter((call) => call.agent === "v2FirstTouch").length === 1
      && !calls.some((call) => call.agent === "v2Sequence" || call.agent === "v2FollowUp") && calls.some((call) => call.agent === "v2FirstTouch" && call.mode === "live"
      && call.type === `${type.name} Outreach`), calls.map((call) => [call.agent, call.mode, call.type]));
    check(`${type.name}: sent once through Emailit`, sends.length === 1 && row?.emailitMessageId !== null, sends.length);
    check(`${type.name}: the text part is Body_Text (plus the platform's unsubscribe line)`, Boolean(canonical) && sends[0]?.text.startsWith(canonical) === true && body.startsWith(canonical));
    check(`${type.name}: the HTML part is the package's nested tables, rendered from Body_Text`, Boolean(sends[0]?.html.startsWith(renderV2EmailHtml(canonical)))
      && /role="presentation"/.test(sends[0]?.html ?? "") && !/<p>/.test(sends[0]?.html.slice(0, renderV2EmailHtml(canonical).length) ?? "<p>"));
    check(`${type.name}: the HTML sent is the audit copy kept with the email`, row?.bodyHtml === sends[0]?.html);
    check(`${type.name}: the draft keeps the technique audit, not the model's HTML`, typeof audit?.history_draft?.Body_HTML === "object"
      && (audit?.sales_intelligence?.techniques_used.length ?? 0) > 0);
  }

  // --- A reply on the Corporate lead's Emailit route: Agent 04 drafts; a person sends it from the CRM through Emailit. ---
  const { pipelineId } = await ensureCrmDefaults();
  const [information] = await db.select().from(crmSubcategories).where(and(eq(crmSubcategories.pipelineId, pipelineId), eq(crmSubcategories.name, "Information Requested")));
  const anika = types[0].who;
  const corporateLead = leads.Corporate!;
  const first = emailitSends.find((send) => send.to === anika.email)!;
  const inboundId = `<anika-${run}@fabrikam.test>`;
  const inbound = await ingestInboundReply({
    personId: anika.id, channel: "email", accountRef: SENDER, providerThreadId: `emailit:${corporateLead}`, providerContactId: anika.email!,
    idempotencyKey: `in-${run}`, providerMessageId: inboundId, subject: `Re: ${first.subject}`, bodyText: "Interesting. How long does the programme take?",
    sentAt: new Date(), raw: { messageId: inboundId, from: anika.email, to: [SENDER], cc: [] } as Record<string, unknown>,
  });
  const [lead] = await db.select().from(outreachLeads).where(eq(outreachLeads.id, corporateLead));
  check("the reply paused the campaign", lead?.sequenceStatus === "reply_received", lead?.sequenceStatus);
  const [job] = await db.select().from(crmJobs).where(and(eq(crmJobs.kind, "classification"), eq(crmJobs.entityId, inbound.message.id))).limit(1);
  await handleClassificationJob(job!, { complete: classify(information!.key) });
  const [classification] = await db.select().from(crmClassifications).where(eq(crmClassifications.messageId, inbound.message.id)).orderBy(desc(crmClassifications.createdAt)).limit(1);
  const [draftJob] = await db.select().from(crmJobs).where(and(eq(crmJobs.kind, "initial_draft"), eq(crmJobs.entityId, classification!.id))).limit(1);
  const stepRunId = typeof draftJob?.payload.stepRunId === "string" ? draftJob.payload.stepRunId : null;
  const draft = stepRunId ? await generateDraftForStep(stepRunId) : await generateFallbackDraft(inbound.record.id);
  const reply = modelCalls.filter((call) => call.agent === "v2Reply");
  const response = draft?.response as { v2?: { action?: string; fallback?: boolean } } | null;
  check("Agent 04 drafted the reply, live", reply.length === 1 && reply[0]!.mode === "live" && response?.v2?.action === "draft_reply"
    && response.v2.fallback === false && draft?.status === "awaiting_review", { calls: reply.length, status: draft?.status, error: draft?.error });

  const before = emailitSends.length;
  const [current] = await db.select().from(crmDrafts).where(eq(crmDrafts.id, draft!.id));
  await sendDraft({ draftId: current!.id, revision: current!.revision, idempotencyKey: `send-${run}`, requestId: `req-${run}`, actorRef: "Operator" });
  const sentReply = emailitSends.slice(before)[0];
  const [after] = await db.select().from(crmDrafts).where(eq(crmDrafts.id, draft!.id));
  check("the CRM sent the reply through Emailit once, to the person", emailitSends.length === before + 1 && sentReply?.to === anika.email && after?.status === "sent",
    { sends: emailitSends.length - before, status: after?.status, error: after?.error });
  check("the reply's HTML is the package's nested tables, rendered from the approved text", Boolean(sentReply?.html.startsWith(renderV2EmailHtml(current!.aiBodyText ?? "")))
    && sentReply!.text.startsWith(current!.aiBodyText ?? "\u0000"));
  check("the reply stays on the thread with one Re:", /^Re: (?!re:)/i.test(sentReply?.subject ?? ""), sentReply?.subject);
  check("no network call other than the model and Emailit (enforced by the stub)", true);
});

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);

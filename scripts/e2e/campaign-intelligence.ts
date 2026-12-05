import { campaignResearchView } from "@/lib/research/campaign";
import { approvePersonResearch, personSubject, rejectPersonResearch, upsertResearch } from "@/lib/research/store";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { organizations, users } from "@/lib/auth/schema";
import { people } from "@/lib/leads/schema";
import { gridProviderCredentials, gridProviders } from "@/lib/grid/schema";
import { encryptIntegrationCredentials } from "@/lib/integrations/credentials";
import { runInOrganization } from "@/lib/tenancy/scope";
import { saveByokSettings } from "@/lib/ai/byok";
import { approvePromptVersion, createPromptDraft, publishPromptVersion } from "@/lib/agent-prompts/store";
import { starterPrompt } from "@/lib/agent-prompts/config";
import { approveOrganizationProfile } from "@/lib/organization-intelligence/store";
import { blankProfile } from "@/lib/organization-intelligence/profile";
import { createCampaign, getCampaign, setCampaignStatus } from "@/lib/outreach/campaigns";
import { addAudience, audienceFilter, audiencePage } from "@/lib/outreach/intelligence/audience";
import { approveCampaignIntelligence, saveCampaignIntelligence, suggestCampaign } from "@/lib/outreach/intelligence/strategy";
import { approvePersonalized, generatePersonalized, personalizationContext } from "@/lib/outreach/intelligence/personalization";
import { reviewCampaign } from "@/lib/outreach/intelligence/review";
import { mailboxes, outreachEmails, outreachLeads, suppressionList } from "@/lib/outreach/schema";
import { checkEmailitConnection, saveEmailitConnection } from "@/lib/outreach/emailit/connections";
import { approveEmailitSequence, sequenceApproval, updateEmailitConsent } from "@/lib/outreach/emailit/campaign";
import { buildMailboxQueues } from "@/lib/outreach/buildQueue";
import { runSchedulerTick } from "@/lib/outreach/scheduler";

const url = new URL(process.env.DATABASE_URL ?? "");
if (url.hostname !== "127.0.0.1" || !/^\/agentsdr_intelligence_qa_\d+$/.test(url.pathname)) {
  throw new Error("Use an isolated local agentsdr_intelligence_qa_<pid> database.");
}
process.env.BETTER_AUTH_URL = "https://agentsdr-test.example";
delete process.env.PAUSE_EMAIL_OUTBOUND;

// The queue builder uses the real clock. Keep the fixture window in the past
// so the test behaves the same before or after noon, in every time zone.
const fixtureDay = new Date(Date.now() - 2 * 86400000);
fixtureDay.setUTCHours(12, 0, 0, 0);
const fixtureTime = (minutes = 0) => new Date(fixtureDay.getTime() + minutes * 60000);

const brief = { objective: "Start a discussion", audience: "Operations", positioning: "Reporting tools",
  claims: "Use only approved facts", instructions: "Keep it short." };
const step = { objective: "Invite discussion", approach: "Consultative", subjectInstructions: "Specific subject", bodyInstructions: "One relevant fact",
  cta: "Ask for a conversation", waitDays: 0, stopConditions: "Stop after replies and opt-outs." };

let generations = 0;
let writes = 0;
const recipients: string[] = [];
const fetchBefore = globalThis.fetch;
globalThis.fetch = Object.assign(async (resource: RequestInfo | URL, init?: RequestInit) => {
  const address = new URL(resource instanceof Request ? resource.url : resource);
  if (address.origin === "https://api.emailit.com") {
    if (address.pathname.endsWith("/domains")) return Response.json({ data: [{ name: "fixture.test", verification_status: "verified" }] });
    assert.ok(new Headers(init?.headers).get("idempotency-key"));
    const payload = JSON.parse(String(init?.body));
    assert.match(payload.html, /^<table .*Unsubscribe/);
    assert.match(payload.text, /https:\/\/agentsdr-test.example\/unsubscribe/);
    recipients.push(payload.to[0]);
    writes += 1;
    return Response.json({ id: `em_fixture${writes}`, message_id: `<fixture${writes}@fixture.test>`, status: "accepted" });
  }
  assert.equal(address.origin, "https://openrouter.ai");
  if (address.pathname.endsWith("/models")) return Response.json({ data: [{ id: "fixture/model", name: "Fixture",
    supported_parameters: ["tools"], architecture: { output_modalities: ["text"] }, pricing: { prompt: "0.000001", completion: "0.000002" } }] });
  assert.equal(address.pathname, "/api/v1/chat/completions");
  const payload = JSON.parse(String(init?.body));
  const tool = payload.tools[0].function.name;
  const input = JSON.parse(payload.messages[1].content).input;
  let result: unknown;
  if (tool === "submit_campaign_strategy") {
    assert.ok(input.samples.length);
    result = { brief, steps: [step] };
  } else {
    assert.equal(tool, "submit_personalized_campaign_email");
    generations += 1;
    const name = input.facts.find((fact: { id: string }) => fact.id === "contact-name").text;
    // Each step gets its own subject: the writer rejects a lead's repeated subject (ADR-006 §8).
    const subject = input.pastEmails.length ? `Reporting walkthrough for ${name}` : `Reporting discussion for ${name}`;
    const body = input.pastEmails.length ? `Hi ${name},\n\nWould a short walkthrough of the reporting workflow help?` : `Hi ${name},\n\nWould a conversation about reporting workflows be useful?`;
    result = { evidence: ["contact-name"], ...(input.part !== "body" ? { subject } : {}), ...(input.part !== "subject" ? { body } : {}) };
  }
  return Response.json({ id: "fixture", model: "fixture/model", usage: { cost: 0.001, total_tokens: 50 }, choices: [{
    finish_reason: "tool_calls", message: { tool_calls: [{ type: "function", function: { name: tool, arguments: JSON.stringify(result) } }] },
  }] });
}, { preconnect: fetchBefore.preconnect });

try {
  const [org, other] = await db.insert(organizations).values([{ name: "Campaign AI fixture", slug: "campaign-ai-fixture" },
    { name: "Other", slug: "campaign-ai-other" }]).returning();
  const [actor] = await db.insert(users).values({ name: "Fixture", email: "operator@example.test" }).returning();
  await db.insert(people).values({ organizationId: other.id, source: "fixture", email: "outside@example.test", fullName: "Audience outside" });
  const researchScope = await runInOrganization(org.id, async () => {
    await approveOrganizationProfile(blankProfile("Approved fixture"), 0, actor.id);
    const [connection] = await db.insert(gridProviders).values({ organizationId: org.id, key: "ai-openrouter-fixture", name: "Fixture", enabled: true,
      config: { aiProviderKey: "openrouter", verification: { status: "verified" } } }).returning();
    await db.insert(gridProviderCredentials).values({ providerId: connection.id, encryptedPayload: encryptIntegrationCredentials({ apiKey: "fixture-key" }) });
    await saveByokSettings({ connectionId: connection.id, providers: ["openrouter"], modelsByProvider: { openrouter: ["fixture/model"] },
      defaultModel: { provider: "openrouter", modelId: "fixture/model" }, transcriptionModel: null, byokOnlyConfirmed: false });
    for (const role of ["outreach", "followUp"] as const) {
      await createPromptDraft(role, 0, starterPrompt(role), actor.id);
      await approvePromptVersion(role, 1, actor.id);
      await publishPromptVersion(role, 1, actor.id);
    }
    const audience = await db.insert(people).values(Array.from({ length: 51 }, (_, index) => ({ organizationId: org.id, source: "fixture",
      email: `batch${index}@example.test`, fullName: `Audience ${index}` }))).returning();
    await db.insert(suppressionList).values({ organizationId: org.id, email: audience[1].email!, reason: "unsubscribed" });
    const group = await createCampaign({ name: "Audience test" });
    const filter = audienceFilter.parse({ q: "Audience" });
    assert.equal((await audiencePage(filter, 2)).rows.length, 1);
    const selected = await addAudience(group.id, filter, { all: true, except: [audience[0].id] });
    assert.equal(selected.requested, 50);
    assert.equal(selected.added, 49);
    assert.equal(selected.skippedSuppressed, 1);
    assert.equal((await addAudience(group.id, filter, { ids: [audience[3].id] })).skippedDuplicate, 1);

    const provider = await saveEmailitConnection({ name: "Fixture", senderEmail: "host@fixture.test", senderName: "Fixture",
      inboundDomain: "reply.fixture.test", replyTo: "", apiKey: "fixture-key", signingSecret: "", webhookId: "" });
    await checkEmailitConnection(provider.id, "sending");
    await db.update(mailboxes).set({ workingHours: { timezone: "UTC", days: Object.fromEntries(
      ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((day) => [day, { enabled: true, from: "00:00", to: "23:59" }]),
    ) as never } }).where(eq(mailboxes.id, provider.id));

    // D3: these fixture leads have no verified research, so automatic mode writes each email,
    // holds it for review and sends nothing; once a person approves it, the next tick sends it.
    async function approveHeld(campaignId: string, leadId: string, step: number, mailboxId: string, now: Date) {
      await buildMailboxQueues({ organizationIds: [org.id] });
      const held = await runSchedulerTick({ now, send: async () => { throw new Error("an unreviewed email must not send"); } });
      assert.equal(held.sent, 0, "unverified research waits for review");
      const [state] = await db.select({ hold: outreachLeads.holdReason }).from(outreachLeads).where(eq(outreachLeads.id, leadId));
      assert.equal(state.hold, "needs_review");
      const context = await personalizationContext(campaignId, leadId, step);
      assert.equal(context.draft?.status, "needs_review");
      await approvePersonalized(context, context.draft!.id, actor.id);
      await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, mailboxId));
    }

    for (const [index, mode] of (["manual", "automatic"] as const).entries()) {
      const campaign = await createCampaign({ name: mode, emailitMailboxId: provider.id });
      await addAudience(campaign.id, filter, { ids: [audience[index + 2].id] });
      const [lead] = await db.select().from(outreachLeads).where(eq(outreachLeads.campaignId, campaign.id));
      const proposal = await suggestCampaign(campaign.id, "Keep it short.", org.name, AbortSignal.timeout(10000));
      assert.equal(proposal.brief.objective, brief.objective);
      let strategy = await saveCampaignIntelligence(campaign.id, 0, { ...proposal, mode });
      assert.ok((await reviewCampaign(campaign.id)).blockers.length);
      await approveCampaignIntelligence(campaign.id, strategy.revision, actor.id);
      await updateEmailitConsent(campaign.id, lead.id, "Fixture contact opted in", actor.id);

      if (mode === "manual") {
        const first = await generatePersonalized(await personalizationContext(campaign.id, lead.id, 1), "all", org.name, AbortSignal.timeout(10000));
        const cached = await generatePersonalized(await personalizationContext(campaign.id, lead.id, 1), "all", org.name, AbortSignal.timeout(10000));
        assert.equal(cached.id, first.id);
        assert.equal(generations, 1);
        const edited = await generatePersonalized(await personalizationContext(campaign.id, lead.id, 1), "subject", org.name, AbortSignal.timeout(10000), true);
        assert.equal(edited.body, first.body);
        await approvePersonalized(await personalizationContext(campaign.id, lead.id, 1), edited.id, actor.id);
        strategy = await saveCampaignIntelligence(campaign.id, strategy.revision, { ...proposal, mode, brief: { ...brief, objective: "Updated strategy" } });
        assert.equal((await personalizationContext(campaign.id, lead.id, 1)).draft, null);
        await approveCampaignIntelligence(campaign.id, strategy.revision, actor.id);
        const current = await generatePersonalized(await personalizationContext(campaign.id, lead.id, 1), "all", org.name, AbortSignal.timeout(10000));
        await approvePersonalized(await personalizationContext(campaign.id, lead.id, 1), current.id, actor.id);
      }
      let current = (await getCampaign(campaign.id))!;
      await approveEmailitSequence(current.id, sequenceApproval(current));
      current = (await getCampaign(campaign.id))!;
      const readiness = await reviewCampaign(current.id);
      assert.equal(readiness.ready, 1);
      assert.deepEqual(readiness.blockers, []);
      assert.ok(await setCampaignStatus(current.id, "active", current));
      await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, provider.id));
      if (mode === "automatic") await approveHeld(current.id, lead.id, 1, provider.id, fixtureTime());
      await buildMailboxQueues({ organizationIds: [org.id] });
      const firstTick = await runSchedulerTick({ now: fixtureTime() });
      assert.equal(firstTick.sent, 1, mode);
      const [sent] = await db.select().from(outreachEmails).where(eq(outreachEmails.leadId, lead.id));
      assert.equal(sent.status, "sent");
      await runSchedulerTick({ now: fixtureTime(1) });
    }
    assert.deepEqual(recipients, [audience[2].email, audience[3].email]);
    assert.equal(writes, 2);
    assert.equal(generations, 4);

    const [emailitMailbox] = await db.select().from(mailboxes).where(eq(mailboxes.id, provider.id));
    const [gmail] = await db.insert(mailboxes).values({ organizationId: org.id, status: "connected",
      emailAddress: "gmail@fixture.test", workingHours: emailitMailbox.workingHours }).returning();
    const gmailCampaign = await createCampaign({ name: "Gmail personalization" });
    await addAudience(gmailCampaign.id, filter, { ids: [audience[4].id] });
    const [lead] = await db.select().from(outreachLeads).where(eq(outreachLeads.campaignId, gmailCampaign.id));
    const configured = await saveCampaignIntelligence(gmailCampaign.id, 0, { mode: "automatic", brief, steps: [step, { ...step, waitDays: 1 }] });
    await approveCampaignIntelligence(gmailCampaign.id, configured.revision, actor.id);
    await updateEmailitConsent(gmailCampaign.id, lead.id, "Fixture contact opted in", actor.id);
    assert.match((await reviewCampaign(gmailCampaign.id)).blockers.join(" "), /Google Workspace/);
    const current = (await getCampaign(gmailCampaign.id))!;
    assert.ok(await setCampaignStatus(current.id, "active", current));
    await approveHeld(gmailCampaign.id, lead.id, 1, gmail.id, fixtureTime());
    await buildMailboxQueues({ organizationIds: [org.id] });
    let gmailSends = 0;
    const gmailTick = await runSchedulerTick({ now: fixtureTime(), send: async (email) => {
      gmailSends += 1;
      assert.equal(email.from, gmail.emailAddress);
      assert.deepEqual(email.to, [audience[4].email]);
      assert.match(email.subject, /Audience 4/);
      assert.match(email.html ?? "", /^<table .*Unsubscribe/);
      return { id: "gmail-fixture", messageId: "<gmail-fixture@fixture.test>", threadId: "gmail-thread" };
    } });
    assert.equal(gmailTick.sent, 1);
    assert.equal(gmailSends, 1);
    assert.equal(generations, 5);
    const [scheduledFollowUp] = await db.select({ next: outreachLeads.nextSendAt }).from(outreachLeads).where(eq(outreachLeads.id, lead.id));
    assert.equal(scheduledFollowUp.next?.getTime(), fixtureTime().getTime() + 86400000);
    await db.update(outreachLeads).set({ nextSendAt: fixtureTime(14) }).where(eq(outreachLeads.id, lead.id));
    await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, gmail.id));
    const leadAfterFirst = (await db.select().from(outreachLeads).where(eq(outreachLeads.id, lead.id)))[0];
    assert.equal(leadAfterFirst.currentStep, 1);
    assert.equal(leadAfterFirst.sequenceStatus, "initial_sent");
    await approveHeld(gmailCampaign.id, lead.id, 2, gmail.id, fixtureTime(15));
    const followUpQueue = await buildMailboxQueues({ organizationIds: [org.id] });
    assert.equal(followUpQueue.followUpsQueued, 1, JSON.stringify(followUpQueue));
    const followUpTick = await runSchedulerTick({ now: fixtureTime(15), send: async (email) => {
      assert.match(email.text, /walkthrough of the reporting workflow/);
      gmailSends += 1;
      return { id: "gmail-follow-up", messageId: "<gmail-follow-up@fixture.test>", threadId: "gmail-follow-up-thread" };
    } });
    assert.equal(followUpTick.sent, 1, JSON.stringify(followUpTick));
    assert.equal(gmailSends, 2);
    assert.equal(generations, 6);

    const digest = "a".repeat(64);
    const researchedAt = new Date();
    await upsertResearch({
      subjectKey: personSubject(audience[4].id), personId: audience[4].id, origin: "agent", status: "complete",
      report: { summary: "Evidence fixture", companyResearch: "", contactResearch: "", salesIntelligence: "",
        icpFit: { value: "Unknown", reason: "", evidence: [] }, temperature: { value: "Unknown", reason: "", evidence: [] },
        intent: { value: "Unknown", reason: "", evidence: [] }, buyingSignalQuote: "", confidence: "Medium",
        recommendedService: "", salesApproach: "", emailAngle: "", gaps: [], citedSources: [1] },
      facts: [{ id: "research-1", text: "Fixture evidence", grounded: true, sources: [1] }],
      sources: [{ id: 1, label: "Fixture source", kind: "external", url: "https://example.test/source", excerpt: "Fixture evidence", retrievedAt: researchedAt.toISOString() }],
      verification: "needs_review", digest, researchedAt, expiresAt: new Date(researchedAt.getTime() + 86400000),
    });
    const evidence = (await campaignResearchView(gmailCampaign.id, lead.id)).research;
    assert.equal(evidence?.sources[0].label, "Fixture source");
    assert.ok(!("excerpt" in evidence!.sources[0]));
    await assert.rejects(approvePersonResearch(audience[4].id, "b".repeat(64), actor.id), /changed/);
    await approvePersonResearch(audience[4].id, digest, actor.id);
    assert.equal((await campaignResearchView(gmailCampaign.id, lead.id)).research?.verification, "verified");
    await assert.rejects(rejectPersonResearch(audience[4].id, actor.id, "Fixture rejection", "b".repeat(64)), /changed/);
    await rejectPersonResearch(audience[4].id, actor.id, "Fixture rejection", digest);
    assert.equal((await campaignResearchView(gmailCampaign.id, lead.id)).research?.verification, "rejected");
    return { campaignId: gmailCampaign.id, enrollmentId: lead.id };
  });
  await runInOrganization(other.id, () => assert.rejects(campaignResearchView(researchScope.campaignId, researchScope.enrollmentId), /unavailable/));
  console.log("Campaign intelligence passed: all matching and exclusions, tenant isolation, mock AI strategy and personalization, subject regeneration, cache and invalidation, launch review, manual and automatic Emailit sends, unverified research held for review before sending (D3), personalized Gmail initial and follow-up dispatch, no duplicate send, scoped research sources and version-bound review.");
} finally { globalThis.fetch = fetchBefore; }

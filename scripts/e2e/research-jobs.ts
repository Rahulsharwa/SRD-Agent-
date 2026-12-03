import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { organizations, users } from "@/lib/auth/schema";
import { companies, people } from "@/lib/leads/schema";
import { gridProviderCredentials, gridProviders } from "@/lib/grid/schema";
import { encryptIntegrationCredentials } from "@/lib/integrations/credentials";
import { runInOrganization } from "@/lib/tenancy/scope";
import { saveByokSettings } from "@/lib/ai/byok";
import { approvePromptVersion, createPromptDraft, publishPromptVersion } from "@/lib/agent-prompts/store";
import { starterPrompt } from "@/lib/agent-prompts/config";
import { approveOrganizationProfile } from "@/lib/organization-intelligence/store";
import { blankProfile } from "@/lib/organization-intelligence/profile";
import { saveProvider } from "@/lib/v2/provider-config";
import { emailDigest } from "@/lib/imported-leads/activity";
import { createCampaign, getCampaign, setCampaignStatus } from "@/lib/outreach/campaigns";
import { addAudience, audienceFilter } from "@/lib/outreach/intelligence/audience";
import { approveCampaignIntelligence, saveCampaignIntelligence } from "@/lib/outreach/intelligence/strategy";
import { personalizationContext } from "@/lib/outreach/intelligence/personalization";
import { cancelGenerationJob, campaignJobs, getGenerationJob, processJob, startGenerationJob } from "@/lib/outreach/intelligence/jobs";
import { mailboxes, outreachEmailDrafts, outreachEmails, outreachGenerationJobItems, outreachLeads } from "@/lib/outreach/schema";
import { checkEmailitConnection, saveEmailitConnection } from "@/lib/outreach/emailit/connections";
import { approveEmailitSequence, sequenceApproval, updateEmailitConsent } from "@/lib/outreach/emailit/campaign";
import { buildMailboxQueues } from "@/lib/outreach/buildQueue";
import { runSchedulerTick } from "@/lib/outreach/scheduler";
import { researchPerson } from "@/lib/research/run";
import { leadResearch } from "@/lib/research/schema";
import { personResearch, rejectPersonResearch, researchEvidence, summarize } from "@/lib/research/store";

const summarizeFor = (row: Awaited<ReturnType<typeof personResearch>>) => row && summarize(row).verification;

/**
 * Phase 4 (ADR-006): People research into the store, evidence grounding and
 * automatic verification, verified-research automatic sending (and unverified
 * research held), server bulk generation with uniqueness, retry → review,
 * cancellation, and workspace isolation. Outbound providers are mocked.
 */
const url = new URL(process.env.DATABASE_URL ?? "");
if (url.hostname !== "127.0.0.1" || !/^\/agentsdr_intelligence_qa_\d+$/.test(url.pathname)) {
  throw new Error("Use an isolated local agentsdr_intelligence_qa_<pid> database.");
}
process.env.BETTER_AUTH_URL = "https://agentsdr-test.example";
delete process.env.PAUSE_EMAIL_OUTBOUND;

const fixtureDay = new Date(Date.now() - 2 * 86400000);
fixtureDay.setUTCHours(12, 0, 0, 0);
const fixtureTime = (minutes = 0) => new Date(fixtureDay.getTime() + minutes * 60000);
const brief = { objective: "Start a discussion", audience: "Operations", positioning: "Dispatch tools",
  claims: "Use only approved facts", instructions: "Keep it short." };
const step = { objective: "Invite discussion", approach: "Consultative", subjectInstructions: "Specific subject", bodyInstructions: "One relevant fact",
  cta: "Ask for a conversation", waitDays: 0, stopConditions: "Stop after replies and opt-outs." };

const ACME_NEWS = "Acme Logistics opened a second warehouse in Rotterdam in October 2026 and is hiring 40 drivers for the new site.";
const ACME_BLOG = "Acme Logistics moved its dispatch planning to a new routing platform this autumn, according to its operations blog.";
let writes = 0;
let generations = 0;
let research = 0;
let failFor = "";
let slowMs = 0;
const fetchBefore = globalThis.fetch;
globalThis.fetch = Object.assign(async (resource: RequestInfo | URL, init?: RequestInit) => {
  const address = new URL(resource instanceof Request ? resource.url : resource);
  if (address.origin === "https://api.emailit.com") {
    if (address.pathname.endsWith("/domains")) return Response.json({ data: [{ name: "fixture.test", verification_status: "verified" }] });
    writes += 1;
    return Response.json({ id: `em_fixture${writes}`, message_id: `<fixture${writes}@fixture.test>`, status: "accepted" });
  }
  if (address.origin === "https://api.apify.com") {
    const input = JSON.parse(String(init?.body));
    // Only Acme has public evidence; the other company has none.
    return Response.json(input.company === "Acme Logistics" ? [
      { url: "https://acme.example/news", text: ACME_NEWS }, { url: "https://acme.example/blog", text: ACME_BLOG },
    ] : []);
  }
  assert.equal(address.origin, "https://openrouter.ai");
  if (address.pathname.endsWith("/models")) return Response.json({ data: [{ id: "fixture/model", name: "Fixture",
    supported_parameters: ["tools"], architecture: { output_modalities: ["text"] }, pricing: { prompt: "0.000001", completion: "0.000002" } }] });
  const payload = JSON.parse(String(init?.body));
  const tool = payload.tools[0].function.name;
  const input = JSON.parse(payload.messages[1].content).input;
  let result: unknown;
  if (tool === "submit_lead_research") {
    research += 1;
    const external = input.sources.filter((source: { kind: string }) => source.kind === "external").map((source: { id: number }) => source.id);
    result = {
      summary: "Acme Logistics is expanding in Rotterdam.", companyResearch: "Logistics operator.", contactResearch: "Runs operations.",
      salesIntelligence: "Expansion may strain dispatch.", icpFit: { value: external.length ? "High" : "Unknown", reason: "Operations-heavy expansion", evidence: external.slice(0, 1) },
      temperature: { value: "Unknown", reason: "No buying signal", evidence: [] }, intent: { value: "Unknown", reason: "No buying signal", evidence: [] },
      buyingSignalQuote: "", confidence: "High", recommendedService: "Dispatch visibility", salesApproach: "Consultative", emailAngle: "New Rotterdam site",
      gaps: ["Revenue unknown"], citedSources: external,
      facts: external.length ? [
        { text: "Acme Logistics opened a second warehouse in Rotterdam in October 2026.", sources: [external[0]] },
        { text: "Acme Logistics is hiring 40 drivers for the new site.", sources: [external[0]] },
        { text: "Acme Logistics moved its dispatch planning to a new routing platform.", sources: [external[1]] },
        // Not in any source: must not be grounded, and must never reach the writer.
        { text: "Acme Logistics is unhappy with its current billing vendor Zuora.", sources: [external[1]] },
      ] : [],
    };
  } else {
    assert.equal(tool, "submit_personalized_campaign_email");
    generations += 1;
    if (slowMs) await new Promise((resolve) => setTimeout(resolve, slowMs));
    const name = input.facts.find((fact: { id: string }) => fact.id === "contact-name").text;
    // The model is down for this lead: a fast failure the writer retries with backoff.
    if (failFor && name === failFor) return Response.json({ error: { message: "upstream down" } }, { status: 503 });
    {
      assert.ok(!input.facts.some((fact: { text: string }) => /Zuora/.test(fact.text)), "ungrounded facts never reach the writer");
      const fact = input.facts.find((item: { id: string }) => item.id.startsWith("research-")) ?? input.facts.find((item: { id: string }) => item.id === "contact-name");
      const subject = /follow-up/i.test(input.step.subjectInstructions) ? `Following up, ${name}` : `${name}: a question about dispatch`;
      result = { evidence: [fact.id], ...(input.part !== "body" ? { subject } : {}),
        ...(input.part !== "subject" ? { body: `Hi ${name},\n\n${fact.text} Would a short conversation about dispatch help?` } : {}) };
    }
  }
  return Response.json({ id: "fixture", model: "fixture/model", usage: { cost: 0.001, total_tokens: 50 }, choices: [{
    finish_reason: "tool_calls", message: { tool_calls: [{ type: "function", function: { name: tool, arguments: JSON.stringify(result) } }] },
  }] });
}, { preconnect: fetchBefore.preconnect });

try {
  const [org, other] = await db.insert(organizations).values([{ name: "Research fixture", slug: "research-fixture" },
    { name: "Other research", slug: "research-other" }]).returning();
  const [actor] = await db.insert(users).values({ name: "Fixture", email: "research-operator@example.test" }).returning();

  const scope = await runInOrganization(org.id, async () => {
    await approveOrganizationProfile(blankProfile("Approved fixture"), 0, actor.id);
    const [connection] = await db.insert(gridProviders).values({ organizationId: org.id, key: "ai-openrouter-fixture", name: "Fixture", enabled: true,
      config: { aiProviderKey: "openrouter", verification: { status: "verified" } } }).returning();
    await db.insert(gridProviderCredentials).values({ providerId: connection.id, encryptedPayload: encryptIntegrationCredentials({ apiKey: "fixture-key" }) });
    await saveByokSettings({ connectionId: connection.id, providers: ["openrouter"], modelsByProvider: { openrouter: ["fixture/model"] },
      defaultModel: { provider: "openrouter", modelId: "fixture/model" }, transcriptionModel: null, byokOnlyConfirmed: false });
    for (const role of ["research", "outreach", "followUp"] as const) {
      await createPromptDraft(role, 0, starterPrompt(role), actor.id);
      await approvePromptVersion(role, 1, actor.id);
      await publishPromptVersion(role, 1, actor.id);
    }
    await saveProvider("apify", { secret: "fixture-apify", values: { actorId: "fixture~research", actorInput: JSON.stringify({ company: "{{company}}" }),
      actorOutput: JSON.stringify({ url: "url", text: "text" }), approvedHosts: "acme.example" } });

    const [acme, quiet] = await db.insert(companies).values([{ organizationId: org.id, source: "fixture", domain: "acme.example", name: "Acme Logistics" },
      { organizationId: org.id, source: "fixture", domain: "quiet.example", name: "Quiet Holdings" }]).returning();
    const [jane, sam] = await db.insert(people).values([
      { organizationId: org.id, source: "fixture", email: "jane@acme.example", fullName: "Jane Verified", title: "VP Operations", companyId: acme.id },
      { organizationId: org.id, source: "fixture", email: "sam@quiet.example", fullName: "Sam Unverified", title: "COO", companyId: quiet.id },
    ]).returning();

    // 1. People research goes into the store, with grounding, confidence and automatic verification.

    console.log("· 1");
    const strong = await researchPerson(jane.id, org.name, AbortSignal.timeout(10000));
    assert.equal(strong?.status, "complete");
    assert.equal(strong?.facts.filter((fact) => fact.grounded).length, 3);
    assert.equal(strong?.facts.find((fact) => /Zuora/.test(fact.text))?.grounded, false);
    assert.equal(strong?.confidence, "High");
    assert.equal(strong?.verification, "verified", JSON.stringify(strong?.notes));
    const weak = await researchPerson(sam.id, org.name, AbortSignal.timeout(10000));
    assert.equal(weak?.status, "partial");
    assert.equal(weak?.verification, "needs_review");
    assert.ok(weak?.notes.some((note) => /external source/.test(note)));
    assert.equal(research, 2);
    // Without a verified recipient, verified research does not qualify an email to send unseen.
    assert.equal((await researchEvidence(jane.id, jane.email))?.approved, false);
    // A verifier result for Jane's current address (the EmailVerify call itself is not mocked here).
    await db.update(leadResearch).set({ emailStatus: "Verified", emailDigest: emailDigest(jane.email!), emailCheckedAt: new Date() })
      .where(and(eq(leadResearch.organizationId, org.id), eq(leadResearch.personId, jane.id)));
    assert.equal((await researchEvidence(jane.id, jane.email))?.approved, true);

    // 2. Automatic campaign: the server job writes every lead's email; verified research is ready, the rest waits for review.

    console.log("· 2");
    const provider = await saveEmailitConnection({ name: "Fixture", senderEmail: "host@fixture.test", senderName: "Fixture",
      inboundDomain: "reply.fixture.test", replyTo: "", apiKey: "fixture-key", signingSecret: "", webhookId: "" });
    await checkEmailitConnection(provider.id, "sending");
    await db.update(mailboxes).set({ workingHours: { timezone: "UTC", days: Object.fromEntries(
      ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((day) => [day, { enabled: true, from: "00:00", to: "23:59" }]),
    ) as never } }).where(eq(mailboxes.id, provider.id));
    const campaign = await createCampaign({ name: "Automatic research", emailitMailboxId: provider.id });
    await addAudience(campaign.id, audienceFilter.parse({}), { ids: [jane.id, sam.id] });
    const leads = await db.select().from(outreachLeads).where(eq(outreachLeads.campaignId, campaign.id));
    const janeLead = leads.find((lead) => lead.personId === jane.id)!;
    const samLead = leads.find((lead) => lead.personId === sam.id)!;
    const strategy = await saveCampaignIntelligence(campaign.id, 0, { mode: "automatic", brief, steps: [step, { ...step, subjectInstructions: "A follow-up subject", waitDays: 1 }] });
    await approveCampaignIntelligence(campaign.id, strategy.revision, actor.id);
    for (const lead of leads) await updateEmailitConsent(campaign.id, lead.id, "Fixture contact opted in", actor.id);

    const job = await startGenerationJob(campaign.id, { kind: "generate", createdBy: actor.id, organizationName: org.name });
    assert.equal(job.total, 4, "two leads × two steps");
    await assert.rejects(startGenerationJob(campaign.id, { kind: "generate", createdBy: actor.id, organizationName: org.name }), /already has a job/);
    await processJob(job.id);
    const view = (await getGenerationJob(campaign.id, job.id))!;
    assert.equal(view.status, "completed");
    assert.deepEqual({ done: view.counts.done, review: view.counts.review, pending: view.counts.pending }, { done: 2, review: 2, pending: 0 }, JSON.stringify(view));
    assert.equal((await personalizationContext(campaign.id, janeLead.id, 1)).draft?.status, "ready");
    assert.equal((await personalizationContext(campaign.id, samLead.id, 1)).draft?.status, "needs_review");
    const written = await db.select({ subject: outreachEmailDrafts.subject }).from(outreachEmailDrafts)
      .where(and(eq(outreachEmailDrafts.campaignId, campaign.id), eq(outreachEmailDrafts.status, "ready")));
    const reviewed = await db.select({ subject: outreachEmailDrafts.subject }).from(outreachEmailDrafts)
      .where(and(eq(outreachEmailDrafts.campaignId, campaign.id), eq(outreachEmailDrafts.status, "needs_review")));
    const all = [...written, ...reviewed].map((row) => row.subject);
    assert.equal(all.length, 4);
    assert.equal(new Set(all).size, 4, "every lead and step has its own subject");

    let current = (await getCampaign(campaign.id))!;
    await approveEmailitSequence(current.id, sequenceApproval(current));
    current = (await getCampaign(campaign.id))!;
    assert.ok(await setCampaignStatus(current.id, "active", current));
    await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, provider.id));
    await buildMailboxQueues({ organizationIds: [org.id] });
    for (const minute of [0, 1, 2]) {
      await runSchedulerTick({ now: fixtureTime(minute) });
      await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, provider.id));
    }
    const sent = await db.select().from(outreachEmails).where(eq(outreachEmails.status, "sent"));
    assert.deepEqual(sent.map((email) => email.leadId), [janeLead.id], "only verified, cited research sends without a person");
    assert.equal(writes, 1);
    const [samState] = await db.select({ hold: outreachLeads.holdReason }).from(outreachLeads).where(eq(outreachLeads.id, samLead.id));
    assert.equal(samState.hold, "needs_review");

    // 3. Retry with backoff, then manual review — never a template.

    console.log("· 3");
    const retry = await createCampaign({ name: "Retry" });
    const [failing] = await db.insert(people).values({ organizationId: org.id, source: "fixture", email: "fail@quiet.example", fullName: "Failing Lead", companyId: quiet.id }).returning();
    await addAudience(retry.id, audienceFilter.parse({}), { ids: [failing.id] });
    const retryStrategy = await saveCampaignIntelligence(retry.id, 0, { mode: "manual", brief, steps: [step] });
    await approveCampaignIntelligence(retry.id, retryStrategy.revision, actor.id);
    failFor = "Failing Lead";
    const retryJob = await startGenerationJob(retry.id, { kind: "generate", createdBy: actor.id, organizationName: org.name });
    // Fast-forward the backoff: due items become runnable at once (a Drizzle query runs only when awaited or then'd).
    const clock = setInterval(() => void db.update(outreachGenerationJobItems).set({ nextAttemptAt: new Date(0) })
      .where(and(eq(outreachGenerationJobItems.jobId, retryJob.id), eq(outreachGenerationJobItems.status, "pending"))).then(() => undefined), 200);
    try { await processJob(retryJob.id); } finally { clearInterval(clock); }
    const retried = (await getGenerationJob(retry.id, retryJob.id))!;
    assert.equal(retried.counts.review, 1, JSON.stringify(retried));
    const [item] = await db.select().from(outreachGenerationJobItems).where(eq(outreachGenerationJobItems.jobId, retryJob.id));
    assert.equal(item.attempts, 3);
    const drafts = await db.select().from(outreachEmailDrafts).where(eq(outreachEmailDrafts.campaignId, retry.id));
    assert.ok(drafts.every((draft) => draft.status === "failed"), "no template or partial email is stored");
    failFor = "";

    // 4. Cancellation stops the rest of the job.

    console.log("· 4");
    const bulk = await createCampaign({ name: "Cancel" });
    const crowd = await db.insert(people).values(Array.from({ length: 12 }, (_, index) => ({ organizationId: org.id, source: "fixture",
      email: `crowd${index}@quiet.example`, fullName: `Crowd ${index}`, companyId: quiet.id }))).returning();
    await addAudience(bulk.id, audienceFilter.parse({}), { ids: crowd.map((person) => person.id) });
    const bulkStrategy = await saveCampaignIntelligence(bulk.id, 0, { mode: "manual", brief, steps: [step] });
    await approveCampaignIntelligence(bulk.id, bulkStrategy.revision, actor.id);
    slowMs = 300;
    const before = generations;
    const bulkJob = await startGenerationJob(bulk.id, { kind: "generate", createdBy: actor.id, organizationName: org.name, concurrency: 2 });
    const running = processJob(bulkJob.id);
    await new Promise((resolve) => setTimeout(resolve, 700));
    await cancelGenerationJob(bulk.id, bulkJob.id);
    await running;
    slowMs = 0;
    const cancelled = (await getGenerationJob(bulk.id, bulkJob.id))!;
    assert.equal(cancelled.status, "cancelled");
    assert.ok(cancelled.counts.skipped >= 6, JSON.stringify(cancelled.counts));
    assert.ok(generations - before < 12, "cancellation stopped the remaining writes");

    // 5. Rejected research is not used, and research expires.

    console.log("· 5");
    await rejectPersonResearch(jane.id, actor.id, "Wrong company", (await personResearch(jane.id))!.digest);
    assert.equal(await researchEvidence(jane.id, jane.email), null);
    await db.update(leadResearch).set({ verification: "verified", verifiedBy: null, researchedAt: new Date(Date.now() - 120 * 86400000) })
      .where(and(eq(leadResearch.organizationId, org.id), eq(leadResearch.personId, jane.id)));
    assert.equal(await researchEvidence(jane.id, jane.email), null, "expired research is not used");
    assert.equal(summarizeFor(await personResearch(jane.id)), "needs_review");

    return { campaignId: campaign.id, jobId: job.id, personId: jane.id };
  });

  // 6. Workspace isolation: another organization sees none of it.

  console.log("· 6");
  await runInOrganization(other.id, async () => {
    assert.equal(await getGenerationJob(scope.campaignId, scope.jobId), null);
    assert.deepEqual(await campaignJobs(scope.campaignId), []);
    await assert.rejects(cancelGenerationJob(scope.campaignId, scope.jobId), /already finished/);
    await assert.rejects(startGenerationJob(scope.campaignId, { kind: "generate", createdBy: null, organizationName: "Other" }), /unavailable/);
    assert.equal(await personResearch(scope.personId), null);
    await assert.rejects(researchPerson(scope.personId, "Other", AbortSignal.timeout(5000)), /not found/);
  });
  console.log("Research and jobs passed: People research into the store, grounding (ungrounded facts withheld), confidence and automatic verification, verified-research automatic send with the unverified lead held, server bulk job with unique subjects, retry with backoff → review without a template, cancellation, rejection and expiry, workspace isolation.");
} finally { globalThis.fetch = fetchBefore; }
process.exit(0);

/**
 * Phase 3 (ADR-005) guarantees of AI campaign drafts, against an isolated
 * local database with OpenRouter mocked:
 *
 *   DATABASE_URL=postgres://…@127.0.0.1:…/agentsdr_intelligence_qa_<n> \
 *     bun --conditions=react-server run scripts/e2e/campaign-drafts.ts
 *
 * Backfill from the legacy jsonb, dual-write, one generation in flight, retry
 * with backoff then manual review with nothing sent (no template fallback),
 * strategy and evidence changes retiring approvals, bulk approve over
 * "all matching except", draft cost and provenance, suppression and
 * permission holds, no duplicate send, and organization isolation.
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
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
import { createCampaign, getCampaign, setCampaignStatus, updateCampaignMailboxes } from "@/lib/outreach/campaigns";
import { addAudience, audienceFilter } from "@/lib/outreach/intelligence/audience";
import { approveCampaignIntelligence, refineStep, saveCampaignIntelligence, summarizeAudience } from "@/lib/outreach/intelligence/strategy";
import { approvePersonalized, generatePersonalized, personalizationContext } from "@/lib/outreach/intelligence/personalization";
import { listDrafts, resolveSelection, reviewDrafts } from "@/lib/outreach/intelligence/drafts";
import { reviewCampaign } from "@/lib/outreach/intelligence/review";
import { mailboxes, outreachEmailDrafts, outreachEmails, outreachLeads, suppressionList } from "@/lib/outreach/schema";
import { updateEmailitConsent } from "@/lib/outreach/emailit/campaign";
import { buildMailboxQueues } from "@/lib/outreach/buildQueue";
import { runSchedulerTick } from "@/lib/outreach/scheduler";
import { MAX_AUTOMATIC_ATTEMPTS } from "@/lib/outreach/intelligence/policy";

const url = new URL(process.env.DATABASE_URL ?? "");
if (url.hostname !== "127.0.0.1" || !/^\/agentsdr_intelligence_qa_\d+$/.test(url.pathname)) {
  throw new Error("Use an isolated local agentsdr_intelligence_qa_<pid> database.");
}
process.env.BETTER_AUTH_URL = "https://agentsdr-test.example";
delete process.env.PAUSE_EMAIL_OUTBOUND;

const fixtureDay = new Date(Date.now() - 2 * 86400000);
fixtureDay.setUTCHours(12, 0, 0, 0);
const at = (minutes = 0) => new Date(fixtureDay.getTime() + minutes * 60000);
const brief = { objective: "Start a discussion", audience: "Operations", positioning: "Reporting tools", claims: "Use only approved facts", instructions: "" };
const step = { objective: "Invite discussion", approach: "Consultative", subjectInstructions: "Specific subject", bodyInstructions: "One relevant fact",
  cta: "Ask for a conversation", waitDays: 0, stopConditions: "Stop after replies and opt-outs." };

let generations = 0;
let failModel = false;
let slow: Promise<void> | null = null;
const fetchBefore = globalThis.fetch;
globalThis.fetch = Object.assign(async (resource: RequestInfo | URL, init?: RequestInit) => {
  const address = new URL(resource instanceof Request ? resource.url : resource);
  assert.equal(address.origin, "https://openrouter.ai", `unexpected network call to ${address.origin}`);
  if (address.pathname.endsWith("/models")) return Response.json({ data: [{ id: "fixture/model", name: "Fixture",
    supported_parameters: ["tools"], architecture: { output_modalities: ["text"] }, pricing: { prompt: "0.000001", completion: "0.000002" } }] });
  const payload = JSON.parse(String(init?.body));
  const tool = payload.tools[0].function.name;
  const input = JSON.parse(payload.messages[1].content).input;
  if (failModel) return Response.json({ error: { message: "upstream down" } }, { status: 503 });
  let result: unknown;
  if (tool === "submit_campaign_step") result = { ...input.step, objective: `Refined: ${input.request}`, waitDays: 4 };
  else {
    assert.equal(tool, "submit_personalized_campaign_email");
    generations += 1;
    if (slow) await slow;
    const name = input.facts.find((fact: { id: string }) => fact.id === "contact-name").text;
    const role = input.facts.find((fact: { id: string }) => fact.id === "contact-role")?.text ?? "operations";
    result = { evidence: ["contact-name"], ...(input.part !== "body" ? { subject: `Reporting for ${name}` } : {}),
      ...(input.part !== "subject" ? { body: `Hi ${name},\n\nAs ${role}, would a reporting conversation help?` } : {}) };
  }
  return Response.json({ id: "fixture", model: "fixture/model", usage: { cost: 0.002, total_tokens: 60, prompt_tokens: 40, completion_tokens: 20 }, choices: [{
    finish_reason: "tool_calls", message: { tool_calls: [{ type: "function", function: { name: tool, arguments: JSON.stringify(result) } }] },
  }] });
}, { preconnect: fetchBefore.preconnect });

const allDays = { timezone: "UTC", days: Object.fromEntries(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
  .map((day) => [day, { enabled: true, from: "00:00", to: "23:59" }])) } as never;

try {
  const [org, other] = await db.insert(organizations).values([{ name: "Drafts fixture", slug: "drafts-fixture" }, { name: "Other", slug: "drafts-other" }]).returning();
  const [actor] = await db.insert(users).values({ name: "Fixture", email: "drafts-operator@example.test" }).returning();
  let foreignCampaign = "";
  await runInOrganization(other.id, async () => { foreignCampaign = (await createCampaign({ name: "Foreign", ai: { mode: "manual" } })).id; });

  await runInOrganization(org.id, async () => {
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
    const audience = await db.insert(people).values(Array.from({ length: 8 }, (_, index) => ({ organizationId: org.id, source: "fixture",
      email: `draft${index}@example.test`, fullName: `Draft ${index}`, title: "Head of Operations" }))).returning();
    const [gmail] = await db.insert(mailboxes).values({ organizationId: org.id, status: "connected", emailAddress: "gmail@drafts.test", workingHours: allDays }).returning();
    const filter = audienceFilter.parse({ q: "Draft" });

    // --- New campaigns are AI-native: a template sequence never sends. ---
    const campaign = await createCampaign({ name: "Manual drafts", ai: { mode: "manual" } });
    assert.equal(campaign.intelligence?.revision, 0);
    await addAudience(campaign.id, filter, { ids: audience.slice(0, 5).map((person) => person.id) });
    const summary = await summarizeAudience(campaign.id);
    assert.equal(summary.total, 5);
    assert.equal(summary.titles[0]?.value, "Head of Operations");
    const saved = await saveCampaignIntelligence(campaign.id, 0, { mode: "manual", brief, steps: [step] });
    assert.equal(saved.history.length, 0, "the empty starting strategy is not history");
    const strategy = await approveCampaignIntelligence(campaign.id, saved.revision, actor.id);
    const leads = await db.select().from(outreachLeads).where(eq(outreachLeads.campaignId, campaign.id));
    for (const lead of leads) await updateEmailitConsent(campaign.id, lead.id, "Fixture opted in", actor.id);

    // --- One generation in flight per lead and step. ---
    let release!: () => void;
    slow = new Promise((resolve) => { release = resolve; });
    const lead = leads[0]!;
    const first = generatePersonalized(await personalizationContext(campaign.id, lead.id, 1), "all", org.name, AbortSignal.timeout(10000));
    await new Promise((resolve) => setTimeout(resolve, 150));
    await assert.rejects(generatePersonalized(await personalizationContext(campaign.id, lead.id, 1), "all", org.name, AbortSignal.timeout(10000)),
      /already being written/);
    release(); slow = null;
    const draft = await first;
    assert.equal(generations, 1);
    assert.equal(draft.status, "ready");
    assert.equal(draft.model, "fixture/model");
    assert.equal(draft.agentPromptVersion, 1);
    assert.deepEqual(draft.evidence, ["contact-name"]);
    assert.ok(draft.executionId);

    // --- Dual-write: the legacy jsonb carries the same draft and approval. ---
    await approvePersonalized(await personalizationContext(campaign.id, lead.id, 1), draft.id, actor.id);
    const [legacy] = await db.select({ drafts: outreachLeads.personalizedDrafts }).from(outreachLeads).where(eq(outreachLeads.id, lead.id));
    assert.equal(legacy.drafts?.[0]?.id, draft.id);
    assert.ok(legacy.drafts?.[0]?.approvedAt);

    // --- Evidence change retires the approval (stale), without touching other leads. ---
    await db.update(people).set({ title: "VP Operations" }).where(eq(people.id, lead.personId));
    const changed = await personalizationContext(campaign.id, lead.id, 1);
    assert.equal(changed.draft, null);
    assert.equal(changed.stale, true);
    const rewritten = await generatePersonalized(changed, "all", org.name, AbortSignal.timeout(10000));
    assert.match(rewritten.body, /VP Operations/);
    const [old] = await db.select({ status: outreachEmailDrafts.status }).from(outreachEmailDrafts).where(eq(outreachEmailDrafts.id, draft.id));
    assert.equal(old.status, "superseded");

    // --- Drafts list: counts, cost and provenance; bulk approve "all except". ---
    for (const item of leads.slice(1, 4)) await generatePersonalized(await personalizationContext(campaign.id, item.id, 1), "all", org.name, AbortSignal.timeout(10000));
    let list = await listDrafts(campaign.id, { step: 1, status: "all", q: "", page: 1 });
    assert.equal(list.total, 5);
    assert.equal(list.counts.ready, 4);
    assert.equal(list.counts.missing, 1);
    assert.ok(list.rows.some((row) => (row.cost ?? 0) > 0), "draft cost comes from its execution's usage events");
    const except = leads[3]!.id;
    const selected = await resolveSelection(campaign.id, { all: true, except: [except], filter: { step: 1, status: "ready", q: "", page: 1 } });
    assert.equal(selected.length, 3);
    const bulk = await reviewDrafts(campaign.id, selected, 1, "approve", actor.id);
    assert.equal(bulk.applied, 3);
    list = await listDrafts(campaign.id, { step: 1, status: "all", q: "", page: 1 });
    assert.equal(list.counts.approved, 3);
    assert.equal(list.counts.ready, 1);
    const [bulkLegacy] = await db.select({ drafts: outreachLeads.personalizedDrafts }).from(outreachLeads).where(eq(outreachLeads.id, selected[0]!));
    assert.ok(bulkLegacy.drafts?.[0]?.approvedAt, "bulk approval is dual-written");

    // --- Review counts approved drafts in SQL; manual mode holds the rest. ---
    const review = await reviewCampaign(campaign.id);
    assert.equal(review.ready, 3);
    assert.equal(review.exclusions.approval, 2);

    // --- Suppression holds; approved leads send once; the rest wait with reasons; no template. ---
    await db.insert(suppressionList).values({ organizationId: org.id, email: (await db.select().from(people).where(eq(people.id, leads[1]!.personId)))[0]!.email!, reason: "unsubscribed" });
    assert.ok(await updateCampaignMailboxes(campaign.id, [gmail.id]));
    const current = (await getCampaign(campaign.id))!;
    assert.ok(await setCampaignStatus(current.id, "active", current));
    await buildMailboxQueues({ organizationIds: [org.id] });
    const sentTo: string[] = [];
    const send = async (email: { to: string[]; subject: string; text: string }) => {
      sentTo.push(email.to[0]!);
      assert.match(email.subject, /^Reporting for Draft \d$/, "only personalized subjects are sent");
      return { id: `g${sentTo.length}`, messageId: `<g${sentTo.length}@drafts.test>`, threadId: `t${sentTo.length}` };
    };
    for (let minute = 0; minute < 12; minute += 1) {
      await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, gmail.id));
      await runSchedulerTick({ now: at(minute), send });
    }
    assert.ok(!sentTo.includes(`draft1@example.test`), "suppressed lead never sent");
    assert.equal(new Set(sentTo).size, sentTo.length, "no duplicate sends");
    const states = await db.select({ id: outreachLeads.id, hold: outreachLeads.holdReason, step: outreachLeads.currentStep, status: outreachLeads.sequenceStatus }).from(outreachLeads)
      .where(eq(outreachLeads.campaignId, campaign.id));
    const sentDrafts = await db.select().from(outreachEmailDrafts).where(and(eq(outreachEmailDrafts.campaignId, campaign.id), eq(outreachEmailDrafts.status, "sent")));
    assert.equal(sentDrafts.length, sentTo.length);
    assert.ok(sentDrafts.every((row) => row.sentEmailId), "a sent draft points at its email");
    assert.equal(states.find((item) => item.id === leads[1]!.id)?.status, "suppressed", "the suppressed lead ends as suppressed");
    // Manual mode queues only leads with an approved current draft; the others wait unsent and the drafts list says why.
    assert.deepEqual(states.filter((item) => item.step === 0 && item.status === "pending").map((item) => item.id).sort(), [leads[3]!.id, leads[4]!.id].sort());
    const waiting = await listDrafts(campaign.id, { step: 1, status: "all", q: "", page: 1 });
    assert.equal(waiting.counts.sent, 2);
    assert.equal(waiting.counts.ready, 1);
    assert.equal(waiting.counts.missing, 1);

    // --- Strategy change retires live drafts and approvals. ---
    await setCampaignStatus(campaign.id, "paused");
    await assert.rejects(saveCampaignIntelligence(campaign.id, strategy.revision, { mode: "manual", brief, steps: [{ ...step, objective: "Changed" }] }),
      /has sent messages/, "a sent campaign keeps its sequence");

    // --- Automatic mode: failures retry with backoff, then need review; nothing sent, no fallback. ---
    const auto = await createCampaign({ name: "Automatic drafts", ai: { mode: "automatic" } });
    await addAudience(auto.id, filter, { ids: [audience[6]!.id] });
    const autoStrategy = await saveCampaignIntelligence(auto.id, 0, { mode: "automatic", brief, steps: [step] });
    await approveCampaignIntelligence(auto.id, autoStrategy.revision, actor.id);
    const [autoLead] = await db.select().from(outreachLeads).where(eq(outreachLeads.campaignId, auto.id));
    await updateEmailitConsent(auto.id, autoLead!.id, "Fixture opted in", actor.id);
    assert.ok(await updateCampaignMailboxes(auto.id, [gmail.id]));
    const autoCurrent = (await getCampaign(auto.id))!;
    assert.ok(await setCampaignStatus(auto.id, "active", autoCurrent));
    failModel = true;
    let autoSends = 0;
    const holds: (string | null)[] = [];
    for (let attempt = 0; attempt < MAX_AUTOMATIC_ATTEMPTS + 1; attempt += 1) {
      await db.update(outreachEmailDrafts).set({ nextAttemptAt: null }).where(eq(outreachEmailDrafts.campaignId, auto.id));
      await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, gmail.id));
      await buildMailboxQueues({ organizationIds: [org.id] });
      await runSchedulerTick({ now: at(30 + attempt), send: async () => { autoSends += 1; throw new Error("must not send"); } });
      holds.push((await db.select({ hold: outreachLeads.holdReason }).from(outreachLeads).where(eq(outreachLeads.id, autoLead!.id)))[0]!.hold);
    }
    failModel = false;
    assert.equal(autoSends, 0, "a failed generation never sends anything");
    assert.equal(holds[0], "generation_failed");
    assert.equal(holds.at(-1), "needs_review");
    const failures = await db.select().from(outreachEmailDrafts).where(and(eq(outreachEmailDrafts.leadId, autoLead!.id), eq(outreachEmailDrafts.status, "failed")));
    assert.equal(failures.length, MAX_AUTOMATIC_ATTEMPTS);
    assert.ok(failures.every((row) => row.lastError && row.lastError.length <= 500));
    assert.equal((await db.select().from(outreachEmails).where(eq(outreachEmails.leadId, autoLead!.id))).length, 0);
    // A person can still write it from the preview.
    const manual = await generatePersonalized(await personalizationContext(auto.id, autoLead!.id, 1), "all", org.name, AbortSignal.timeout(10000), true);
    assert.equal(manual.status, "needs_review", "automatic mode holds an email written from unverified research for review (D3)");
    await setCampaignStatus(auto.id, "paused");
    await saveCampaignIntelligence(auto.id, autoStrategy.revision, { mode: "automatic", brief: { ...brief, objective: "Changed" }, steps: [step] });
    const [retired] = await db.select({ status: outreachEmailDrafts.status }).from(outreachEmailDrafts).where(eq(outreachEmailDrafts.id, manual.id));
    assert.equal(retired.status, "superseded", "a new strategy version retires live drafts");

    // --- Step refine changes only the requested step. ---
    const refined = await refineStep(auto.id, { brief, steps: [step, { ...step, objective: "Second" }], index: 1, request: "shorter" }, org.name, AbortSignal.timeout(10000));
    assert.equal(refined.objective, "Refined: shorter");
    assert.equal(refined.waitDays, 4);

    // --- Organization isolation. ---
    await assert.rejects(listDrafts(foreignCampaign, { step: 1, status: "all", q: "", page: 1 }), /strategy first|unavailable/i);
    assert.deepEqual(await resolveSelection(foreignCampaign, { ids: leads.map((item) => item.id) }), []);
    const foreignReview = await reviewDrafts(foreignCampaign, leads.map((item) => item.id), 1, "approve", actor.id).catch((error: Error) => error);
    assert.ok(foreignReview instanceof Error, "another organization's campaign is unavailable");
  });

  await runInOrganization(other.id, async () => {
    assert.equal((await db.select().from(outreachEmailDrafts)).filter((row) => row.organizationId === org.id).length > 0, true);
    // In its own organization, a new AI campaign without a sequence still lists its (empty) audience, and nothing of org's.
    const visible = await listDrafts(foreignCampaign, { step: 1, status: "all", q: "", page: 1 });
    assert.equal(visible.total, 0, "the audience list shows only this organization's leads");
  });

  // --- Backfill: legacy jsonb drafts become rows (newest live, approval kept, older superseded). ---
  await runInOrganization(org.id, async () => {
    const legacyCampaign = await createCampaign({ name: "Legacy jsonb" });
    const person = (await db.select().from(people).where(eq(people.email, "draft7@example.test")))[0]!;
    await addAudience(legacyCampaign.id, audienceFilter.parse({ q: "draft7" }), { ids: [person.id] });
    await saveCampaignIntelligence(legacyCampaign.id, 0, { mode: "manual", brief, steps: [step] });
    const [legacyLead] = await db.select().from(outreachLeads).where(eq(outreachLeads.campaignId, legacyCampaign.id));
    const newest = crypto.randomUUID();
    const older = crypto.randomUUID();
    await db.update(outreachLeads).set({ personalizedDrafts: [
      { id: newest, cacheKey: "k2", step: 1, subject: "New", body: "Newest body", generatedAt: "2026-12-01T00:00:00Z", evidence: ["contact-name"], approvedAt: "2026-12-02T00:00:00Z", approvedBy: actor.id },
      { id: older, cacheKey: "k1", step: 1, subject: "Old", body: "Older body", generatedAt: "2026-11-30T00:00:00Z", evidence: [], approvedAt: null, approvedBy: null },
    ] }).where(eq(outreachLeads.id, legacyLead!.id));
  });
  const migration = await Bun.file(new URL("../../db/migrations/outreach-email-drafts.sql", import.meta.url)).text();
  await db.execute(migration as never);
  const backfilled = await db.select().from(outreachEmailDrafts).where(eq(outreachEmailDrafts.organizationId, org.id));
  const byBody = Object.fromEntries(backfilled.map((row) => [row.body, row]));
  assert.equal(byBody["Newest body"]?.status, "approved");
  assert.equal(byBody["Newest body"]?.approvedBy, actor.id);
  assert.equal(byBody["Older body"]?.status, "superseded");
  await db.execute(migration as never);
  assert.equal((await db.select().from(outreachEmailDrafts).where(eq(outreachEmailDrafts.organizationId, org.id))).length, backfilled.length, "re-running is a no-op");

  console.log("Campaign drafts passed: backfill + re-run, dual-write (single and bulk), one generation in flight, provenance and cost, evidence and strategy invalidation, bulk approve all-except, SQL review, suppression and approval holds, no duplicate send, automatic retry → needs review with nothing sent, step refine, organization isolation.");
} finally { globalThis.fetch = fetchBefore; }

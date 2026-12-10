/** Uses only sanitized data and local Stage 2/3 migrations. Run with --conditions=react-server. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { DEFAULT_AGENT_MODEL_CONFIG } from "@/lib/agent-models/config";
import { agentModelHistory } from "@/lib/agent-models/store";
import { starterPrompt } from "@/lib/agent-prompts/config";
import { runPromptPreview } from "@/lib/agent-prompts/preview";
import { approvePromptVersion, createPromptDraft, currentPublishedPrompt, publishPromptVersion, restorePromptDraft } from "@/lib/agent-prompts/store";
import { initialConfiguration, type DiscoveryConfig } from "@/lib/discovery/config";
import { startExecution } from "@/lib/discovery/execution/store";
import { ingestSearchCheckpoint, searchNovelty } from "@/lib/discovery/memory";
import { applyRecommendations, generateRecommendations } from "@/lib/discovery/strategist";
import { createDiscoveryCampaign, getDiscoveryCampaign, reviewDiscoveryConfiguration, saveDiscoveryConfiguration } from "@/lib/discovery/store";
import { blankFields, blankProfile, SERVICE_FIELDS } from "@/lib/organization-intelligence/profile";
import { approveOrganizationProfile } from "@/lib/organization-intelligence/store";
import { runInOrganization } from "@/lib/tenancy/scope";

const url = new URL(process.env.DATABASE_URL ?? "");
assert.match(url.hostname, /^(localhost|127\.0\.0\.1)$/);
assert.match(url.pathname, /^\/agentsdr_discovery_qa_[a-z0-9_]+$/);
const sql = postgres(url.href, { ssl: false });
const org = randomUUID(), other = randomUUID(), owner = randomUUID();
const run = <T>(fn: () => T) => runInOrganization(org, fn);
const emptyKeyword = initialConfiguration("keyword");
const keyword = (keywords: {industry: string; position: string; countryCode: string; policy?: "new" | "refresh" | "continue"}[], budget: number | null = null): DiscoveryConfig =>
  ({ ...emptyKeyword, name: "Keyword fixture", method: "keyword", keywords, budgetUsdCents: budget });

try {
  await sql`insert into users (id,name,email,email_verified) values (${owner},'Strategy QA',${owner + "@example.test"},true)`;
  await sql`insert into organizations (id,name,slug) values (${org},'Fixture workspace',${org}),(${other},'Other workspace',${other})`;
  const profile = blankProfile("Fixture Industrial Services");
  profile.sales.icp = "Industrial procurement in India";
  profile.sales.industries = "Engineering, Industrial Manufacturing, Automotive, Machine Tools, Metal Fabrication";
  profile.sales.positions = "Procurement Manager, Operations Director";
  profile.sales.preferredMarkets = "India";
  profile.services.push({ ...blankFields(SERVICE_FIELDS), name: "Fixture services" });
  await run(() => approveOrganizationProfile(profile, 0, owner));
  const first = await run(() => createPromptDraft("discovery", 0, starterPrompt("discovery"), owner));
  await run(() => approvePromptVersion("discovery", first.version, owner));
  await run(() => publishPromptVersion("discovery", first.version, owner));
  const second = await run(() => restorePromptDraft("discovery", 1, 1, owner));
  await run(() => approvePromptVersion("discovery", second.version, owner));
  await run(() => publishPromptVersion("discovery", second.version, owner));
  assert.equal((await run(() => currentPublishedPrompt("discovery")))?.version, 2);
  assert.equal(second.systemPrompt, first.systemPrompt);
  await sql`insert into agent_model_versions (organization_id,agent,version,settings,saved_by)
    values (${org},'discovery',1,${JSON.stringify({ ...DEFAULT_AGENT_MODEL_CONFIG, primary: { provider: "openrouter", modelId: "fixture/configured-test-model" } })}::jsonb,${owner})`;
  assert.equal((await run(() => agentModelHistory("discovery")))[0].settings.primary?.modelId, "fixture/configured-test-model");
  await run(() => runPromptPreview({ agent:"discovery", prompt:first, version: first.version, organizationName: "Fixture",
    signal: new AbortController().signal, kind:"preview", sample:"Synthetic sample" }));
  console.log("PASS approved context, independent model persistence, fixture sandbox, publication and rollback");

  const campaign = await run(() => createDiscoveryCampaign(keyword([]), owner));
  const request = { campaignId: campaign.id, revision: 1, requestId: randomUUID(), userId: owner, candidateNames: [] };
  const before = await sql`select (select count(*) from discovery_executions) runs, (select count(*) from outreach_leads) enrollments,
    (select count(*) from outreach_emails) emails, (select count(*) from api_usage_events where provider NOT IN ('discovery-fixture', 'discovery-local')) external`;
  const results = await Promise.all([run(() => generateRecommendations(request)), run(() => generateRecommendations(request))]);
  assert.deepEqual(results[0].payload, results[1].payload);
  const result = results[0];
  assert.equal(result.payload.keywords.length, 10);
  assert.equal(result.profile_version, 1);
  assert.equal(result.prompt_version, 2);
  assert.equal(result.model, "fixture/configured-test-model");
  assert.equal((await run(() => searchNovelty(result.payload.keywords[0].spec))).status, "new");
  await assert.rejects(run(() => generateRecommendations({ ...request, requestId: randomUUID() }, () => ({ keywords: [], companies: [{}] }))), /invalid/);
  await assert.rejects(run(() => generateRecommendations({ ...request, requestId: randomUUID() }, () => { throw new Error("synthetic failure"); })), /could not generate/);
  await assert.rejects(runInOrganization(other, () => applyRecommendations(campaign.id, 1, request.requestId, [0], owner)), /unavailable/);
  const saved = await run(() => applyRecommendations(campaign.id, 1, result.id, [0, 2, 4, 6], owner));
  const data = await run(() => getDiscoveryCampaign(campaign.id));
  assert.equal(data.config.method, "keyword");
  if (data.config.method !== "keyword") throw new Error("Unexpected method");
  assert.deepEqual(data.config.keywords.map((item) => item.industry), [0, 2, 4, 6].map((i) => result.payload.keywords[i].industry));
  assert.equal(saved.approvalStatus, "draft");
  await run(() => reviewDiscoveryConfiguration(campaign.id, 2, "review", owner));
  await run(() => reviewDiscoveryConfiguration(campaign.id, 2, "approve", owner));
  assert.equal((await run(() => searchNovelty(data.config.method === "keyword" ? data.config.keywords[0] : result.payload.keywords[0].spec))).status, "approved");
  const [usage] = await sql`select count(*)::int n, sum(total_tokens)::int tokens, count(actual_cost)::int billed
    from api_usage_events where request_id = ${request.requestId} and organization_id = ${org}`;
  assert.equal(usage.n, 1); assert.equal(usage.tokens, null); assert.equal(usage.billed, 0);
  assert.deepEqual(await sql`select (select count(*) from discovery_executions) runs, (select count(*) from outreach_leads) enrollments,
    (select count(*) from outreach_emails) emails, (select count(*) from api_usage_events where provider NOT IN ('discovery-fixture', 'discovery-local')) external`, before);
  console.log("PASS ten recommendations, request replay, four ordered selections, scoped approval, malformed output, and usage ledger");

  const execution = await run(() => startExecution(campaign.id, 2, randomUUID(), owner, []));
  const checkpoint = async (position: number, complete: boolean) => {
    const [event] = await sql`insert into discovery_checkpoints (organization_id,execution_id,event,details)
      values (${org},${execution.id},'search_coverage',${sql.json({
        position, complete, coverage: { pages: complete ? [1,2] : [1], checkpoint: "fixture-page-1", confirmedExhausted: complete, uniqueProfiles: 9 },
      })}::jsonb) returning id`;
    assert.equal(await run(() => ingestSearchCheckpoint(execution.id, String(event.id))), true);
    assert.equal(await run(() => ingestSearchCheckpoint(execution.id, String(event.id))), true);
  };
  await checkpoint(1, true);
  await checkpoint(2, false);
  const exact = data.config.keywords[0], partial = data.config.keywords[1];
  assert.equal((await run(() => searchNovelty(exact))).status, "exhausted");
  assert.equal((await run(() => searchNovelty(partial))).status, "partial");
  assert.equal((await run(() => searchNovelty({ ...partial, position: "Alternate position" }))).status, "related");
  const blocked = await run(() => createDiscoveryCampaign(keyword([exact]), owner));
  await assert.rejects(run(() => reviewDiscoveryConfiguration(blocked.id, 1, "review", owner)), /coverage/);
  await run(() => saveDiscoveryConfiguration(blocked.id, 1, keyword([{ ...exact, policy: "refresh" }], 100), owner));
  await run(() => reviewDiscoveryConfiguration(blocked.id, 2, "review", owner));
  await run(() => reviewDiscoveryConfiguration(blocked.id, 2, "approve", owner));
  assert.equal((await runInOrganization(other, () => searchNovelty(exact))).status, "new");
  console.log("PASS exact coverage, partial continuation classification, related warnings, tenant scope and new refresh approval");

  const company = await run(() => createDiscoveryCampaign({
    ...initialConfiguration("company"), name: "Company fixture", method: "company", companies: ["Existing Fixture"],
    titles: ["Procurement Director"], equivalents: [{ title: "Procurement Director", equivalent: "Head of Procurement" }], maxEmployeesPerCompany: 20,
  }, owner));
  const proposal = await run(() => generateRecommendations({ ...request, campaignId: company.id, requestId: randomUUID(), candidateNames: ["Sample Co | sample.example | India | Engineering"] }));
  assert.equal(proposal.payload.companies[0].verified, false);
  assert.equal(proposal.payload.companies[0].domain, "sample.example");
  await run(() => applyRecommendations(company.id, 1, proposal.id, [0], owner));
  const current = (await run(() => getDiscoveryCampaign(company.id))).config;
  assert.equal(current.method, "company");
  if (current.method !== "company") throw new Error("Unexpected method");
  assert.deepEqual(current.companies, ["Existing Fixture", "Sample Co"]);
  assert.deepEqual(current.titles, ["Procurement Director"]);
  assert.equal(current.equivalents[0].equivalent, "Head of Procurement");
  console.log("PASS supplied company suggestions preserve approved campaign-wide titles");
  await run(() => approveOrganizationProfile({ ...profile, sales: { ...profile.sales, preferredMarkets: "Germany" } }, 1, owner));
  const pinned = await run(() => generateRecommendations({ ...request, revision: 2, requestId: randomUUID() }));
  assert.equal(pinned.profile_version, 1);
  assert.ok(pinned.payload.keywords.every(({ countryCode }) => countryCode === "IN"));
  console.log("PASS campaign keeps its pinned approved targeting after the organization publishes a new revision");

} finally { await sql.end(); }

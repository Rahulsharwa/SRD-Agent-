/** Run against a disposable migrated database with Bun's react-server condition. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { initialConfiguration, type DiscoveryConfig } from "@/lib/discovery/config";
import { createDiscoveryCampaign, reviewDiscoveryConfiguration, saveDiscoveryConfiguration } from "@/lib/discovery/store";
import { changeExecution, startExecution } from "@/lib/discovery/execution/store";
import { advanceFixture, claimBatch, settleBatch } from "@/lib/discovery/execution/worker";
import { keywordFixtureAdapter } from "@/lib/discovery/execution/keyword-provider";
import type { SerpTransport } from "@/lib/discovery/serp-apify";
import { executionMonitor } from "@/lib/discovery/execution/monitor";
import { runScheduledDiscoveryFixtures } from "@/lib/discovery/execution/scheduled";
import { fixtureAdapter, type DiscoveryAdapter, type FixtureBatch, type ProviderOutcome } from "@/lib/discovery/execution/provider";
import { runInOrganization } from "@/lib/tenancy/scope";

const url = new URL(process.env.DATABASE_URL ?? "");
assert.match(url.hostname, /^(localhost|127\.0\.0\.1)$/);
assert.match(url.pathname, /^\/agentsdr_discovery_qa_[a-z0-9_]+$/);
process.env.AUTH_SIGNUP = "open";
process.env.RESEND_API_KEY = "";
process.env.DISCOVERY_FIXTURES = "true";
process.env.BETTER_AUTH_URL = "http://localhost:3000";
const { auth } = await import("@/lib/auth/server");
const route = await import("@/app/api/lead-discovery/campaigns/[id]/execution/route");

const sql = postgres(url.href, { ssl: false, onnotice: () => {} });
const suffix = randomUUID().slice(0, 10);
const slug = (value: string) => `discovery-${suffix}-${value}`;
const email = (value: string) => `${slug(value)}@workspace.example.test`;

async function session(role: "owner" | "member", organizationId = randomUUID(), createOrg = true) {
  const address = email(randomUUID());
  const password = randomUUID();
  await auth.api.signUpEmail({ body: { name: "Stage 2 fixture", email: address, password } });
  const [user] = await sql`update users set email_verified = true where email = ${address} returning id`;
  if (createOrg) await sql`insert into organizations (id, name, slug) values (${organizationId}, 'Discovery fixture', ${organizationId})`;
  await sql`insert into members (organization_id, user_id, role) values (${organizationId}, ${user.id}, ${role})`;
  const response = await auth.api.signInEmail({ body: { email: address, password }, asResponse: true });
  assert.equal(response.status, 200);
  return { org: organizationId, user: String(user.id), cookie: response.headers.getSetCookie().map((item) => item.split(";")[0]).join("; ") };
}

function fixtureConfig(method: DiscoveryConfig["method"], budgetUsdCents: number | null): DiscoveryConfig {
  const common = { ...initialConfiguration(method), name: "Fixture " + method, budgetUsdCents };
  switch (method) {
    case "keyword": return { ...common, method, keywords: [{ industry: "Software", position: "Manager", countryCode: "IN" }] };
    case "company": return { ...common, method, companies: ["Sample Company"], titles: ["Manager"], equivalents: [], maxEmployeesPerCompany: 10 };
    case "profile": return { ...common, method, profileUrls: ["https://www.linkedin.com/in/sample-profile"] };
  }
}
const candidate = (name: string, sourceRef = name): FixtureBatch => ({
  sourceRef, reference: name, candidate: { profileUrl: "https://www.linkedin.com/in/" + slug(name) },
});
const businessEmail = (name: string) => ({ address: email(name), authorized: true });
const sideEffects = () => sql`select (select count(*) from people) as people,
  (select count(*) from crm_records) as crm, (select count(*) from outreach_leads) as enrollments,
  (select count(*) from outreach_emails) as emails, (select count(*) from crm_jobs) as crm_jobs,
  (select count(*) from grid_jobs) as grid_jobs, (select count(*) from api_usage_events where provider <> 'discovery-fixture') as external_usage`;

try {
  const owner = await session("owner");
  const other = await session("owner");
  const member = await session("member", owner.org, false);
  const own = <T>(work: () => T) => runInOrganization(owner.org, work);
  const runAs = <T>(org: string, work: () => T) => runInOrganization(org, work);

  async function campaign(method: DiscoveryConfig["method"] = "profile", budget: number | null = 100, org = owner, approve = true) {
    return runAs(org.org, async () => {
      const config = fixtureConfig(method, budget);
      const created = await createDiscoveryCampaign(config, org.user);
      if (approve) {
        await reviewDiscoveryConfiguration(created.id, 1, "review", org.user);
        await reviewDiscoveryConfiguration(created.id, 1, "approve", org.user);
      }
      return created.id;
    });
  }
  const start = (id: string, batches: FixtureBatch[], key = randomUUID(), revision = 1) =>
    own(() => startExecution(id, revision, key, owner.user, batches));
  const monitor = (id: string, executionId?: string) => own(() => executionMonitor(id, executionId));
  const advance = (id: string, executionId: string, adapter: DiscoveryAdapter = fixtureAdapter) => own(() => advanceFixture(id, executionId, adapter));
  const control = (id: string, executionId: string, action: "pause" | "resume" | "cancel" | "retry", attempt?: number) =>
    own(() => changeExecution(id, executionId, action, owner.user, attempt));

  const id = await campaign();
  const path = `http://localhost:3000/api/lead-discovery/campaigns/${id}/execution`;
  const params = { params: Promise.resolve({ id }) };
  const body = { action: "start", requestKey: randomUUID(), revision: 1 };
  const request = (cookie: string, method: "GET" | "POST" = "GET", origin = "http://localhost:3000") =>
    new Request(path, { method, headers: { cookie, origin, "content-type": "application/json" }, body: method === "POST" ? JSON.stringify(body) : undefined });
  assert.equal((await route.GET(request(""), params)).status, 401);
  assert.equal((await route.GET(request(other.cookie), params)).status, 404);
  assert.equal((await route.GET(request(member.cookie), params)).status, 200);
  assert.equal((await route.POST(request(member.cookie, "POST"), params)).status, 403);
  assert.equal((await route.POST(request(owner.cookie, "POST", "http://cross-origin.example.test"), params)).status, 403);
  process.env.DISCOVERY_FIXTURES = "false";
  // Fixtures off and no Apify connected: "Connect Apify" (409) since live runs arrived in 9606b88.
  assert.equal((await route.POST(request(owner.cookie, "POST"), params)).status, 409);
  process.env.DISCOVERY_FIXTURES = "true";
  assert.equal((await route.POST(request(other.cookie, "POST"), params)).status, 404);
  assert.equal((await route.POST(request(owner.cookie, "POST"), params)).status, 200);
  const apiRun = (await monitor(id)).selected!;
  await control(id, apiRun.id, "cancel");
  assert.equal((await route.POST(request(owner.cookie, "POST"), params)).status, 200);
  assert.equal((await monitor(id)).history.length, 1);
  console.log("PASS execution API permissions, same-origin, fixture gate, tenancy and terminal POST replay");

  const draft = await campaign("company", 100, owner, false);
  await assert.rejects(start(draft, []), /Approve the current revision/);
  await own(async () => {
    await reviewDiscoveryConfiguration(draft, 1, "review", owner.user);
    await reviewDiscoveryConfiguration(draft, 1, "approve", owner.user);
    await saveDiscoveryConfiguration(draft, 1, fixtureConfig("company", 100), owner.user);
  });
  await assert.rejects(start(draft, []), /Approve the current revision/);

  const shared = candidate("shared");
  const kw = await campaign("keyword");
  const co = await campaign("company");
  const pr = await campaign("profile");
  const key = randomUUID();
  const keywordBatches = [shared, { ...shared, sourceRef: "second-source" }, shared, candidate("ordered")];
  const runs = await Promise.all([
    start(kw, keywordBatches, key),
    start(kw, keywordBatches), start(kw, keywordBatches, key), start(co, [shared]), start(pr, [shared]),
  ]);
  assert.equal(runs[0].id, runs[1].id);
  assert.equal(runs[0].id, runs[2].id);
  await assert.rejects(own(() => saveDiscoveryConfiguration(kw, 1, fixtureConfig("keyword", 100), owner.user)), /Complete or cancel/);
  const crossStart = [[kw, runs[0].id], [co, runs[3].id], [pr, runs[4].id]] as const;
  let submitted = 0;
  const adapter = { ...fixtureAdapter, async submit(operation: Parameters<typeof fixtureAdapter.submit>[0]) {
    submitted += 1;
    return fixtureAdapter.submit(operation);
  } };
  const baselineEffects = await sideEffects();
  await Promise.all(crossStart.map(([cid, rid]) => advance(cid, rid, adapter)));
  assert.equal(submitted, 1);
  const [unique] = await sql`select count(*)::int n from discovery_attributions where execution_id in ${sql(crossStart.map(([, rid]) => rid))}`;
  assert.equal(unique.n, 3);
  const beforeLater = (await monitor(kw)).batches;
  assert.equal(beforeLater.at(-1)?.status, "queued");
  await advance(kw, runs[0].id, adapter);
  await advance(kw, runs[0].id, adapter);
  assert.equal(submitted, 2);
  assert.equal((await monitor(kw)).history[0].status, "completed");
  const [attributions] = await sql`select count(*)::int n, count(distinct identity_id)::int identities from discovery_attributions
    where execution_id in ${sql(crossStart.map(([, rid]) => rid))}`;
  assert.deepEqual({ ...attributions }, { n: 5, identities: 2 });
  assert.deepEqual(await sideEffects(), baselineEffects);

  const isolated = await campaign("profile", 100, other);
  const otherRun = await runAs(other.org, () => startExecution(isolated, 1, randomUUID(), other.user, [shared]));
  await runAs(other.org, () => advanceFixture(isolated, otherRun.id, adapter));
  assert.equal(submitted, 3);
  await assert.rejects(runAs(other.org, () => executionMonitor(kw, runs[0].id)), /unavailable/);
  console.log("PASS concurrent starts, stale approvals, cross-method deduplication, sequential batches, attribution replay and workspace independence");

  const [person] = await sql`insert into people (organization_id, source, linkedin_url, email)
    values (${owner.org}, 'fixture', ${slug("existing")}, ${email("existing")}) returning id`;
  await sql`insert into people (organization_id, source, linkedin_url, email)
    values (${owner.org}, 'fixture', ${slug("conflicting")}, ${email("conflicting")})`;
  await sql`insert into crm_leads (organization_id, email) values (${owner.org}, ${email("legacy")})`;
  const [pipeline] = await sql`insert into crm_pipelines (organization_id, name) values (${owner.org}, 'Fixture pipeline') returning id`;
  const [record] = await sql`insert into crm_records (organization_id, person_id, pipeline_id)
    values (${owner.org}, ${person.id}, ${pipeline.id}) returning id`;
  await sql`insert into crm_conversations (organization_id, person_id, crm_record_id, channel, account_ref, provider_contact_id)
    values (${owner.org}, ${person.id}, ${record.id}, 'linkedin', 'fixture-account', 'Fixture-Identity-ID')`;
  await sql`insert into outreach_suppression_list (organization_id, email, reason) values (${owner.org}, ${email("suppressed")}, 'unsubscribed')`;
  await sql`insert into people (organization_id, source, linkedin_url) values (${owner.org}, 'fixture', ${slug("deleted")})`;
  await sql`delete from people where organization_id = ${owner.org} and linkedin_url = ${slug("deleted")}`;
  const identity = await campaign();
  const identityRun = await start(identity, [
    candidate("existing"),
    { ...candidate("empty", "crm"), candidate: { providerId: { namespace: "crm-linkedin", accountRef: "fixture-account", id: "Fixture-Identity-ID" } } },
    { ...candidate("empty", "legacy"), candidate: { businessEmail: businessEmail("legacy") } },
    { ...candidate("existing", "ambiguous"), candidate: { ...candidate("existing").candidate, businessEmail: businessEmail("conflicting") } },
    { ...candidate("empty", "suppressed"), candidate: { businessEmail: businessEmail("suppressed") } },
    candidate("deleted"),
    { ...candidate("empty", "unverified"), candidate: { businessEmail: { ...businessEmail("only-unverified"), authorized: false } } },
  ]);
  const afterSeed = await sideEffects();
  for (let position = 0; position < 7; position++) await advance(identity, identityRun.id, adapter);
  assert.deepEqual((await monitor(identity)).batches.map((batch) => batch.disposition),
    ["existing", "existing", "existing", "ambiguous", "suppressed", "deleted", "insufficient"]);
  const ambiguous = (await monitor(identity)).batches.find((batch) => batch.disposition === "ambiguous")!;
  const reviewPath = `http://localhost:3000/api/lead-discovery/campaigns/${identity}/execution`;
  function reviewRequest(cookie: string) {
    return new Request(reviewPath, { method: "POST", headers: { cookie, origin: "http://localhost:3000", "content-type": "application/json" },
      body: JSON.stringify({ action: "review_identity", executionId: identityRun.id, batchId: ambiguous.id }) });
  }
  const reviewParams = { params: Promise.resolve({ id: identity }) };
  assert.equal((await route.POST(reviewRequest(other.cookie), reviewParams)).status, 404);
  assert.equal((await route.POST(reviewRequest(owner.cookie), reviewParams)).status, 200);
  assert.equal((await route.POST(reviewRequest(owner.cookie), reviewParams)).status, 200);
  const reviewed = await monitor(identity);
  assert.equal(reviewed.batches.find(({ id }) => id === ambiguous.id)?.disposition, "reviewed_excluded");
  assert.equal(reviewed.checkpoints.filter(({ event }) => event === "identity_reviewed").length, 1);
  assert.deepEqual(await sideEffects(), afterSeed);
  console.log("PASS existing People, CRM and legacy matches, conflicting evidence, deletion, suppression and email authorization");

  const budget = await campaign("profile", 25);
  const budgetRun = await start(budget, [candidate("budget-1"), candidate("budget-2")]);
  const claims = await Promise.all([own(() => claimBatch(budget, budgetRun.id)), own(() => claimBatch(budget, budgetRun.id))]);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal((await monitor(budget)).budget.reserved, "250000");
  await control(budget, budgetRun.id, "pause");
  assert.equal(await advance(budget, budgetRun.id), "idle");
  await control(budget, budgetRun.id, "resume");
  assert.equal(await advance(budget, budgetRun.id), "processed");
  await advance(budget, budgetRun.id);
  const exhausted = await monitor(budget);
  assert.equal(exhausted.selected?.status, "failed");
  assert.equal(exhausted.batches[1].disposition, "budget_unavailable");
  assert.deepEqual(exhausted.budget, { reserved: "0", in_flight: "0", settled: "125000", released: "125000", remaining: "125000" });
  await control(budget, budgetRun.id, "cancel");
  const nextBudgetRun = await start(budget, [candidate("budget-lifetime")]);
  await advance(budget, nextBudgetRun.id);
  assert.equal((await monitor(budget)).batches[0].disposition, "budget_unavailable");
  await control(budget, nextBudgetRun.id, "cancel");

  const unknown = await campaign("company", 100);
  const unknownRun = await start(unknown, [candidate("unknown")]);
  await advance(unknown, unknownRun.id, { ...fixtureAdapter, estimate: () => null });
  assert.equal((await monitor(unknown)).batches[0].disposition, "cost_unknown");
  await control(unknown, unknownRun.id, "cancel");

  const reserved = await campaign();
  const reservedRun = await start(reserved, [candidate("cancel-reservation")]);
  await own(() => claimBatch(reserved, reservedRun.id));
  await control(reserved, reservedRun.id, "cancel");
  await control(reserved, reservedRun.id, "cancel");
  assert.equal((await monitor(reserved)).budget.released, "250000");
  console.log("PASS concurrent budget holds, pause/resume, settlement, exhausted campaign ceiling, unknown cost and idempotent cancellation");

  const recovery = await campaign();
  const recoveryRun = await start(recovery, [candidate("recovery")]);
  await own(() => claimBatch(recovery, recoveryRun.id, fixtureAdapter, new Date(Date.now() - 60_000)));
  let finishSubmit!: (outcome: ProviderOutcome) => void;
  let submissionReady!: () => void;
  const submittedSignal = new Promise<void>((resolve) => { submissionReady = resolve; });
  const stalled = advance(recovery, recoveryRun.id, { ...fixtureAdapter, submit: async () => {
    const result = new Promise<ProviderOutcome>((resolve) => { finishSubmit = resolve; });
    submissionReady();
    return result;
  } });
  await Promise.race([submittedSignal, stalled.then(() => { throw new Error("Worker did not begin submission"); })]);
  const [recoveryBatch] = (await monitor(recovery)).batches;
  await sql`update discovery_batches set lease_until = now() - interval '1 second' where id = ${recoveryBatch.id}`;
  let reconciled = 0;
  await advance(recovery, recoveryRun.id, { ...fixtureAdapter, async reconcile() {
    reconciled++;
    return { state: "pending" };
  } });
  assert.equal(reconciled, 1);
  assert.equal((await monitor(recovery)).budget.in_flight, "250000");
  const lease = await own(() => claimBatch(recovery, recoveryRun.id));
  assert.ok(lease?.reconcile);
  const outcome = { state: "complete", providerRef: "fixture-confirmation", actualMicros: 100_000 } as const;
  assert.equal(await own(() => settleBatch(recovery, lease, outcome)), "processed");
  assert.equal(await own(() => settleBatch(recovery, lease, outcome)), "idle");
  finishSubmit(outcome);
  assert.equal(await stalled, "idle");
  assert.equal((await monitor(recovery)).budget.settled, "100000");
  const [usage] = await sql`select count(*)::int n, count(actual_cost)::int billed from api_usage_events where execution_id = ${recoveryRun.id}`;
  assert.deepEqual({ ...usage }, { n: 1, billed: 0 });
  console.log("PASS reserved lease recovery, interrupted submission, uncertain outcomes, fencing and duplicate settlement events");

  const overrun = await campaign();
  const overrunRun = await start(overrun, [candidate("overrun")]);
  await advance(overrun, overrunRun.id, { ...fixtureAdapter, async submit(operation) {
    return { state: "complete", providerRef: operation.idempotencyKey, actualMicros: 300_000 };
  } });
  assert.equal((await monitor(overrun)).batches[0].disposition, "cost_above_reservation");
  assert.equal((await monitor(overrun)).budget.in_flight, "250000");
  await advance(overrun, overrunRun.id);
  assert.equal((await monitor(overrun)).budget.settled, "125000");
  console.log("PASS over-limit reported cost remains held until reconciled without overspending");

  const retry = await campaign();
  const retryRun = await start(retry, [candidate("retry")]);
  const operations: string[] = [];
  await advance(retry, retryRun.id, { ...fixtureAdapter, async submit(operation) {
    operations.push(operation.idempotencyKey);
    return { state: "failed", actualMicros: 0 };
  } });
  assert.equal((await monitor(retry)).selected?.status, "failed");
  await assert.rejects(control(retry, retryRun.id, "retry", 2), /failed batch changed/);
  await control(retry, retryRun.id, "retry", 1);
  await control(retry, retryRun.id, "retry", 1);
  await advance(retry, retryRun.id, { ...fixtureAdapter, async submit(operation) {
    operations.push(operation.idempotencyKey);
    return fixtureAdapter.submit(operation);
  } });
  assert.equal(new Set(operations).size, 2);
  assert.equal((await monitor(retry)).batches[0].attempt, 2);

  const cancelled = await campaign();
  const cancelledRun = await start(cancelled, [candidate("pending-cancel"), candidate("later-cancel")]);
  await advance(cancelled, cancelledRun.id, { ...fixtureAdapter, async submit() { throw new Error("Fixture timeout"); } });
  await control(cancelled, cancelledRun.id, "cancel");
  assert.equal((await monitor(cancelled)).budget.in_flight, "250000");
  assert.equal((await monitor(cancelled)).selected?.status, "cancelling");
  await advance(cancelled, cancelledRun.id);
  assert.deepEqual((await monitor(cancelled)).batches.map(({ status }) => status), ["cancelled", "cancelled"]);
  assert.equal((await monitor(cancelled)).budget.released, "250000");
  assert.deepEqual(await sideEffects(), afterSeed);

  const scheduled = await campaign();
  const scheduledRun = await start(scheduled, [candidate("scheduled")]);
  assert.ok(await runScheduledDiscoveryFixtures() >= 1);
  assert.equal((await monitor(scheduled, scheduledRun.id)).selected?.status, "completed");
  assert.deepEqual(await sideEffects(), afterSeed);
  const [phase] = await sql`select discovery_status, enrichment_status, synchronization_status, research_status
    from discovery_campaigns where id = ${scheduled}`;
  assert.deepEqual(Object.values(phase), ["not_started", "not_started", "not_started", "not_started"]);
  console.log("PASS retry idempotency, cancelling an uncertain operation, shared scheduler dispatch and no outreach or external operations");

  const keywordConfig = (budgetUsdCents: number, maxProfiles = 10, maxPagesPerKeyword = 5): DiscoveryConfig => ({
    ...initialConfiguration("keyword"), method: "keyword", name: "Keyword pagination fixture", maxProfiles, budgetUsdCents,
    serp: { resultsPerPage: 10, maxPagesPerKeyword },
    keywords: [
      { industry: "Enterprise Training", position: "Learning Director", countryCode: "IN" },
      { industry: "Software", position: "Training Manager", countryCode: "US" },
    ],
  });
  async function startKeyword(config: DiscoveryConfig) {
    return own(async () => {
      const created = await createDiscoveryCampaign(config, owner.user);
      await reviewDiscoveryConfiguration(created.id, 1, "review", owner.user);
      await reviewDiscoveryConfiguration(created.id, 1, "approve", owner.user);
      return startExecution(created.id, 1, randomUUID(), owner.user);
    });
  }

  const keyword = await startKeyword(keywordConfig(200));
  const requested: { keyword: string; page: number }[] = [];
  let repeat = true;
  const transport: SerpTransport = async (input, init) => {
    const { pathname } = new URL(String(input));
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      assert.equal("start" in body, false);
      requested.push(body);
      const number = requested.length;
      return Response.json({ data: { id: "Run" + number, status: "RUNNING" } });
    }
    const number = Number(/Run(\d+)/.exec(pathname)?.[1]);
    assert.ok(Number.isInteger(number) && requested[number - 1]);
    if (pathname.includes("actor-runs")) return Response.json({
      data: { id: "Run" + number, status: "SUCCEEDED", defaultDatasetId: "Run" + number, usageTotalUsd: 0.125 },
    });
    const { page, keyword: query } = requested[number - 1];
    const first = query.includes("Enterprise Training");
    const names = first
      ? page === 1 || (page === 2 && repeat) ? ["keyword-profile-a"] : ["keyword-profile-a", "keyword-profile-b"]
      : page === 1 ? ["keyword-profile-b"] : ["keyword-profile-c"];
    return Response.json([{ page_number: page, next_page: page === 1 ? 2 : null,
      results: names.map((name) => ({ url: "https://in.linkedin.com/in/" + name.toUpperCase() + "/?tracking=1" })),
    }]);
  };
  const keywordTick = () => advance(keyword.campaign_id, keyword.id, keywordFixtureAdapter(transport));
  await Promise.all([keywordTick(), keywordTick()]);
  if ((await monitor(keyword.campaign_id)).selected?.status === "reconciling") await keywordTick();
  assert.equal(requested.length, 1);
  await control(keyword.campaign_id, keyword.id, "pause");
  assert.equal(await keywordTick(), "idle");
  await control(keyword.campaign_id, keyword.id, "resume");
  assert.equal(await keywordTick(), "pending");
  assert.equal(await keywordTick(), "processed");
  assert.equal((await monitor(keyword.campaign_id)).batches[0].disposition, "repeated_page");
  assert.equal(await keywordTick(), "idle");
  repeat = false;
  await control(keyword.campaign_id, keyword.id, "retry", 1);
  for (let tick = 0; tick < 6; tick++) await keywordTick();
  assert.deepEqual(requested.map(({ keyword, page }) => [keyword, page]), [
    ["site:linkedin.com/in Enterprise Training Learning Director India", 1],
    ["site:linkedin.com/in Enterprise Training Learning Director India", 2],
    ["site:linkedin.com/in Enterprise Training Learning Director India", 2],
    ["site:linkedin.com/in Software Training Manager United States", 1],
    ["site:linkedin.com/in Software Training Manager United States", 2],
  ]);
  const report = await monitor(keyword.campaign_id);
  assert.equal(report.selected?.status, "completed");
  assert.deepEqual(report.keywordProfiles.map(({ reference }) => reference).sort(),
    ["a", "b", "c"].map((letter) => "https://www.linkedin.com/in/keyword-profile-" + letter));
  const coverage = await sql`select (details->>'page')::int as page, details->>'reason' as reason
    from discovery_checkpoints where execution_id = ${keyword.id} and event = 'keyword_page_saved' order by id`;
  assert.deepEqual(coverage.map(({ page, reason }) => [page, reason]),
    [[1, "next_page"], [2, "actor_exhausted"], [1, "next_page"], [2, "actor_exhausted"]]);
  const dispositions = await sql`select disposition, count(*)::int n from discovery_attributions
    where execution_id = ${keyword.id} group by disposition order by disposition`;
  assert.deepEqual(dispositions.map(({ disposition, n }) => [disposition, n]), [["duplicate", 2], ["profile_saved", 3]]);
  const [keywordUsage] = await sql`select count(*)::int n, count(actual_cost)::int billed from api_usage_events
    where execution_id = ${keyword.id} and provider = 'apify' and pricing_snapshot->>'simulated' = 'true'`;
  assert.deepEqual({ ...keywordUsage }, { n: 5, billed: 0 });
  assert.equal(report.budget.settled, "625000");

  for (const [config, reason] of [
    [keywordConfig(200, 11, 1), "target_reached"], [{ ...keywordConfig(200), maxProfilesPerKeyword: 1 } as DiscoveryConfig, "profile_limit"], [keywordConfig(30), "budget_limit"],
  ] as const) {
    const limited = await startKeyword(config);
    for (let tick = 0; tick < 12; tick++) await runScheduledDiscoveryFixtures();
    const view = await monitor(limited.campaign_id);
    assert.equal(view.selected?.status, "completed");
    assert.ok(view.batches.some((batch) => batch.disposition === reason), reason + " " + JSON.stringify(view.batches.map((b) => [b.pages, b.saved, b.disposition])));
  }
  for (const [size, cap] of [[2, 0], [10, 20]] as const) {
    const base = keywordConfig(500);
    assert.equal(base.method, "keyword");
    const run = await startKeyword({ ...base, method: "keyword", maxProfilesPerKeyword: cap,
      serp: { resultsPerPage: size, maxPagesPerKeyword: 5 } });
    const calls: { key: string; page: number }[] = [];
    const mocked: SerpTransport = async (input, init) => {
      const path = new URL(input).pathname;
      if (init.method === "POST") {
        const request = JSON.parse(String(init.body));
        assert.equal(request.limit, "10");
        calls.push({ key: request.keyword, page: request.page });
        return Response.json({ data: { id: "Page" + calls.length, status: "RUNNING" } });
      }
      const id = path.split("/").find(part => /^Page\d+$/.test(part))!;
      const entry = calls[Number(id.slice(4)) - 1];
      if (path.includes("/actor-runs/")) return Response.json({
        data: { id, status: "SUCCEEDED", defaultDatasetId: id, usageTotalUsd: 0.125 },
      });
      const keywordTag = entry.key.includes("Enterprise") ? "training" : "software";
      const href = (page: number, n: number) => `https://www.linkedin.com/in/apify-qa-${size}-${keywordTag}-${page}-${n}`;
      const results = Array.from({ length: 8 }, (_, n) => ({ url: href(entry.page, n) }));
      results.push({ url: href(1, 0) }, { url: "https://www.linkedin.com/company/not-a-profile" });
      return Response.json([{ page_number: entry.page, next_page: entry.page === 4 ? null : entry.page + 1, results }]);
    };
    for (let tick = 0; tick < 18; tick++) {
      // A fresh adapter each time forces the worker to reconcile using the saved provider reference.
      await advance(run.campaign_id, run.id, keywordFixtureAdapter(mocked));
    }
    const view = await monitor(run.campaign_id, run.id);
    const expected = cap || 32;
    assert.equal(view.selected?.status, "completed");
    assert.equal(view.keywordProfiles.length, expected * 2);
    const expectedPages = cap ? 3 : 4;
    assert.deepEqual(view.batches.map(batch => [batch.chunk_size, batch.profile_cap, batch.pages, batch.saved, batch.invalid, batch.disposition]),
      Array.from({ length: 2 }, () => [size, cap, expectedPages, expected, expectedPages, cap ? "profile_limit" : "actor_exhausted"]));
    assert.ok(view.batches.every(batch => batch.duplicates >= 2));
    assert.deepEqual(calls.map(call => call.page), Array.from({ length: 2 }, () =>
      Array.from({ length: expectedPages }, (_, index) => index + 1)).flat());
    await advance(run.campaign_id, run.id, keywordFixtureAdapter(mocked));
    assert.equal((await monitor(run.campaign_id, run.id)).keywordProfiles.length, expected * 2);
  }
  console.log("PASS full-page processing in groups of 2 and 10, unlimited exhaustion, independent 20-profile caps, invalid and duplicate accounting");

  // N pages = N × 10 NEW people: repeats are made up with further pages, up to 3× the pages.
  for (const [label, pages, fresh, expectedPages, expectedSaved, reason] of [
    ["target", 2, 8, 3, 20, "target_reached"], ["ceiling", 1, 0, 3, 0, "page_limit"],
  ] as const) {
    const base = keywordConfig(500);
    assert.equal(base.method, "keyword");
    const run = await startKeyword({ ...base, method: "keyword", maxProfilesPerKeyword: 0, keywords: [base.keywords[0]],
      serp: { resultsPerPage: 10, maxPagesPerKeyword: pages } });
    const calls: number[] = [];
    const mocked: SerpTransport = async (input, init) => {
      const path = new URL(input).pathname;
      if (init.method === "POST") {
        calls.push(JSON.parse(String(init.body)).page);
        return Response.json({ data: { id: "Target" + calls.length, status: "RUNNING" } });
      }
      const id = path.split("/").find(part => /^Target\d+$/.test(part))!;
      const page = calls[Number(id.slice(6)) - 1];
      if (path.includes("/actor-runs/")) return Response.json({ data: { id, status: "SUCCEEDED", defaultDatasetId: id, usageTotalUsd: 0.0005 } });
      // "target": 8 people never seen before and 2 repeats a page. "ceiling": a different page each time,
      // but only people the "target" run already saved (its first 20: 8 a page, then 4 to reach its target).
      const seen = (index: number) => `https://www.linkedin.com/in/target-target-${Math.floor(index % 20 / 8) + 1}-${index % 20 % 8}`;
      const results = Array.from({ length: 10 }, (_, n) => ({ url: n < fresh
        ? `https://www.linkedin.com/in/target-${label}-${page}-${n}` : seen(label === "ceiling" ? (page - 1) * 7 + n : n) }));
      return Response.json([{ page_number: page, next_page: page + 1, results }]);
    };
    for (let tick = 0; tick < 12; tick++) await advance(run.campaign_id, run.id, keywordFixtureAdapter(mocked));
    const view = await monitor(run.campaign_id, run.id);
    assert.equal(view.selected?.status, "completed", label);
    assert.deepEqual(calls, Array.from({ length: expectedPages }, (_, index) => index + 1), label);
    assert.equal(view.batches[0].saved, expectedSaved, label);
    assert.deepEqual([view.batches[0].max_pages, view.batches[0].disposition], [pages, reason], label);
  }
  console.log("PASS N pages = N × 10 new people: repeats searched past, stopped at the target or 3× the pages");
  const afterKeyword = await sideEffects();
  const applicationWrites = (rows: typeof afterSeed) => rows.map((row) => Object.entries(row).filter(([key]) => key !== "external_usage"));
  assert.deepEqual(applicationWrites(afterKeyword), applicationWrites(afterSeed));
  console.log("PASS mock Apify page contract, ordered keyword batches, pause/resume, repeated and duplicate-only pages, attribution, limits and simulated spend");

} finally {
  await sql.end();
}

/** Run with Bun's react-server condition against a migrated disposable agentsdr_discovery_qa_* database. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import postgres from "postgres";
import { initialConfiguration, type DiscoveryConfig } from "@/lib/discovery/config";
import { EMPTY_SEARCH } from "@/lib/v2/discovery";

const url = new URL(process.env.DATABASE_URL ?? "");
assert.match(url.hostname, /^(localhost|127\.0\.0\.1)$/);
assert.match(url.pathname, /^\/agentsdr_discovery_qa_[a-z0-9_]+$/);
process.env.AUTH_SIGNUP = "open";
process.env.RESEND_API_KEY = "";
const { auth } = await import("@/lib/auth/server");
const collection = await import("@/app/api/lead-discovery/campaigns/route");
const item = await import("@/app/api/lead-discovery/campaigns/[id]/route");
const savedSearch = await import("@/app/api/lead-discovery/searches/route");
const audience = await import("@/app/api/outreach/campaigns/[id]/people/route");
const sql = postgres(url.href, { ssl: false, onnotice: () => {} });
const base = "http://localhost:3000";
const path = "/api/lead-discovery/campaigns";

async function fixture(role: "owner" | "member", existingOrg?: string) {
  const key = randomUUID();
  const email = `${key}@discovery.example.test`;
  const password = randomUUID();
  await auth.api.signUpEmail({ body: { name: "Discovery fixture", email, password } });
  const [user] = await sql`update users set email_verified = true where email = ${email} returning id`;
  const organizationId = existingOrg ?? randomUUID();
  if (!existingOrg) await sql`insert into organizations (id, name, slug) values (${organizationId}, 'Discovery fixture', ${key})`;
  await sql`insert into members (organization_id, user_id, role) values (${organizationId}, ${user.id}, ${role})`;
  const login = await auth.api.signInEmail({ body: { email, password }, asResponse: true });
  assert.equal(login.status, 200);
  return { organizationId, cookie: login.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ") };
}

function request(relative: string, method = "GET", cookie = "", body?: unknown) {
  return new NextRequest(base + relative, { method, headers: { cookie, origin: base, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
}

async function expect(response: Response, status: number) {
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  return result;
}

async function sideEffects() {
  return sql`select
    (select count(*) from api_usage_events) as usage,
    (select count(*) from grid_jobs) as grid,
    (select count(*) from crm_jobs) as crm,
    (select count(*) from scheduled_job_runs) as scheduled,
    (select count(*) from outreach_leads) as enrollments,
    (select count(*) from outreach_emails) as emails,
    (select count(*) from crm_records) as crm_records`;
}

try {
  const owner = await fixture("owner");
  const other = await fixture("owner");
  const member = await fixture("member", owner.organizationId);
  const before = await sideEffects();
  const configs: DiscoveryConfig[] = [
    { ...initialConfiguration("keyword"), method: "keyword", name: "QA keyword", keywords: [{ industry: "Software", position: "Director", countryCode: "IN" }] },
    { ...initialConfiguration("company"), method: "company", name: "QA company", companies: ["Sample Company"], titles: ["Director"], equivalents: [{ title: "Director", equivalent: "Managing Director" }], maxEmployeesPerCompany: 20 },
    { ...initialConfiguration("profile"), method: "profile", name: "QA profile", profileUrls: ["https://www.linkedin.com/in/discovery-fixture"] },
  ];
  await expect(await collection.GET(request(path)), 401);
  await expect(await collection.POST(request(path, "POST", member.cookie, configs[0])), 403);
  assert.equal((await expect(await collection.GET(request(path, "GET", other.cookie)), 200)).total, 0);
  console.log("PASS authentication, read-only member restrictions and workspace list isolation");

  for (const config of configs) {
    const created = await expect(await collection.POST(request(path, "POST", owner.cookie, config)), 201);
    const params = { params: Promise.resolve({ id: created.id as string }) };
    const detail = `${path}/${created.id}`;
    const patch = (action: string, revision: number, cookie = owner.cookie, replacement?: DiscoveryConfig) =>
      item.PATCH(request(detail, "PATCH", cookie, { action, revision, ...(replacement ? { config: replacement } : {}) }), params);
    await expect(await item.GET(request(detail, "GET", other.cookie), params), 404);
    await expect(await item.GET(request(detail, "GET", member.cookie), params), 200);
    await expect(await patch("approve", 1), 409);
    await expect(await patch("review", 1, member.cookie), 403);
    await expect(await patch("review", 1, other.cookie), 404);
    await expect(await patch("review", 1), 200);
    const races = await Promise.all([patch("save", 1, owner.cookie, config), patch("save", 1, owner.cookie, config)]);
    assert.deepEqual(races.map(({ status }) => status).sort(), [200, 409]);
    await expect(await patch("approve", 1), 409);
    await expect(await patch("approve", 2), 409);
    await expect(await patch("review", 2), 200);
    await expect(await patch("approve", 2, member.cookie), 403);
    const approved = await expect(await patch("approve", 2), 200);
    assert.equal(approved.approvedRevision, 2);
    assert.equal(approved.approvalStatus, "approved");
    for (const field of ["discoveryStatus", "enrichmentStatus", "synchronizationStatus", "researchStatus"]) assert.equal(approved[field], "not_started");
    const again = await expect(await patch("approve", 2), 200);
    assert.equal(again.approvedAt, approved.approvedAt);
    const read = await expect(await item.GET(request(detail, "GET", owner.cookie), params), 200);
    assert.deepEqual(read.history.map(({ revision }: { revision: number }) => revision), [2, 1]);
    await assert.rejects(sql`update discovery_config_versions set config = '{}' where campaign_id = ${created.id}`, /immutable/);
    await assert.rejects(sql`insert into discovery_config_versions (organization_id, campaign_id, revision, config)
      values (${other.organizationId}, ${created.id}, 3, '{}')`, /discovery_config_versions_campaign_fk/);
    const revised = await expect(await patch("save", 2, owner.cookie, { ...config, description: "New planning revision" }), 200);
    assert.equal(revised.approvedRevision, null);
    assert.equal(revised.approvalStatus, "draft");
    console.log(`PASS ${config.method}: scoped draft/review/approval, concurrency, immutable history and invalidation`);
  }

  const incomplete = await expect(await collection.POST(request(path, "POST", owner.cookie,
    { ...initialConfiguration("profile"), name: "Incomplete fixture" })), 201);
  await expect(await item.PATCH(request(`${path}/${incomplete.id}`, "PATCH", owner.cookie, { action: "review", revision: 1 }),
    { params: Promise.resolve({ id: incomplete.id }) }), 422);
  assert.deepEqual(await sideEffects(), before);
  console.log("PASS invalid review and unchanged job, usage, CRM, email and enrollment counts");

  const search = await expect(await savedSearch.POST(request("/api/lead-discovery/searches", "POST", owner.cookie,
    { kind: "saved", criteria: { ...EMPTY_SEARCH, name: "Fixture saved search", industry: "Software" } })), 201);
  const [outreach] = await sql`insert into outreach_campaigns (organization_id, name) values (${owner.organizationId}, 'Fixture audience') returning id`;
  const audiencePath = `/api/outreach/campaigns/${outreach.id}/people?source=people`;
  const picker = await expect(await audience.GET(request(audiencePath, "GET", owner.cookie), { params: Promise.resolve({ id: outreach.id }) }), 200);
  assert.ok(picker.saved.some(({ id }: { id: string }) => id === search.id));
  await expect(await audience.GET(request(audiencePath, "GET", other.cookie), { params: Promise.resolve({ id: outreach.id }) }), 404);
  console.log("PASS existing saved-search and outreach audience picker");
} finally {
  await sql.end();
}

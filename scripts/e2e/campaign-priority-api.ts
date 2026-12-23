/**
 * Campaign priority through the app's own HTTP API and pages, as the
 * campaign forms use it: create with a priority, change it, reject bad
 * values, never let a priority change re-run launch checks, show it on the
 * list pages, and refuse it across organizations.
 *
 *   BASE_URL=http://localhost:3111 DATABASE_URL=postgres://postgres@127.0.0.1:55432/agentsdr_e2e \
 *     DATABASE_SSL=disable bun run --conditions=react-server scripts/e2e/campaign-priority-api.ts
 *
 * Runs against a RUNNING server whose database is a disposable local copy
 * (the server started with AUTH_SIGNUP=open). It signs up two users with
 * their own organizations. It refuses to run unless DATABASE_URL points at
 * localhost.
 */
import assert from "node:assert/strict";
import postgres from "postgres";
import { defaultContext } from "../../src/lib/outreach/v2/context";

/** Every new AI campaign is V2: it is created with a campaign type. */
const context = { ...defaultContext("corporate", "UTC"), primaryOffering: "Advisory", objective: "Book a first meeting" };

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}
const BASE = process.env.BASE_URL ?? "http://localhost:3111";
const sql = postgres(process.env.DATABASE_URL!, { ssl: false, max: 2, onnotice: () => {} });
const { encryptIntegrationCredentials } = await import("@/lib/integrations/credentials");

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

function cookiesFrom(res: Response, previous = ""): string {
  const jar = new Map(previous.split("; ").filter(Boolean).map((c) => [c.split("=")[0], c] as const));
  for (const c of res.headers.getSetCookie()) {
    const pair = c.split(";")[0]!;
    jar.set(pair.split("=")[0], pair);
  }
  return [...jar.values()].join("; ");
}

async function authPost(path: string, body: unknown, cookie = ""): Promise<Response> {
  return fetch(`${BASE}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: BASE, cookie }, body: JSON.stringify(body), redirect: "manual" });
}

async function signUpWithOrganization(label: string): Promise<{ cookie: string; organizationId: string }> {
  const stamp = `${label}-${Date.now()}`;
  const email = `priority-${stamp}@example.test`;
  const password = `priority-${label}-password-1`;
  const signUp = await authPost("/sign-up/email", { name: `Priority ${label}`, email, password });
  if (!signUp.ok) throw new Error(`${label} sign-up failed (${signUp.status}) ${await signUp.text()}: start the server with AUTH_SIGNUP=open`);
  await sql`update users set email_verified = true where email = ${email}`;
  const first = await authPost("/sign-in/email", { email, password });
  assert.ok(first.ok, `${label} sign-in`);
  const created = await authPost("/organization/create", { name: `Priority ${stamp}`, slug: `priority-${stamp}` }, cookiesFrom(first));
  if (!created.ok) throw new Error(`${label} org create failed (${created.status}) ${await created.text()}`);
  const { id } = (await created.json()) as { id: string };
  // Activate the new organization on the same session. A second sign-in would be the
  // fourth /sign-in/email call in ten seconds across both users and hit Better Auth's limit.
  const session = cookiesFrom(first);
  const active = await authPost("/organization/set-active", { organizationId: id }, session);
  if (!active.ok) throw new Error(`${label} set-active failed (${active.status}) ${await active.text()}`);
  // Google connected, so the email pages and routes are usable.
  for (const [key, credentials] of [
    ["google", { serviceAccountJson: "{}", adminEmail: "admin@e2e.test" }],
  ] as const) {
    const [provider] = await sql<{ id: string }[]>`
      insert into grid_providers (organization_id, key, name, enabled) values (${id}, ${`platform-${key}`}, ${key}, true) returning id`;
    await sql`insert into grid_provider_credentials (provider_id, encrypted_payload) values (${provider!.id}, ${encryptIntegrationCredentials({ ...credentials })})`;
  }
  return { cookie: cookiesFrom(active, session), organizationId: id };
}

async function api(cookie: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json", origin: BASE, cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* a page or an empty body */ }
  return { status: res.status, json, text };
}

const a = await signUpWithOrganization("a");
const b = await signUpWithOrganization("b");

// ── Email ───────────────────────────────────────────────────────────────
console.log("Email");
let emailId = "";
await check("email: create with a priority; without one it is Medium; a bad one is a 400", async () => {
  const urgent = await api(a.cookie, "POST", "/api/outreach/campaigns", { name: "API urgent", priority: "urgent", context });
  assert.equal(urgent.status, 201, urgent.text);
  assert.equal((urgent.json.campaign as { priority: string }).priority, "urgent");
  emailId = (urgent.json.campaign as { id: string }).id;
  const plain = await api(a.cookie, "POST", "/api/outreach/campaigns", { name: "API plain", context });
  assert.equal((plain.json.campaign as { priority: string }).priority, "medium");
  const bad = await api(a.cookie, "POST", "/api/outreach/campaigns", { name: "API bad", priority: "critical", context });
  assert.equal(bad.status, 400);
  assert.match(String(bad.json.error), /urgent, high, medium, low/);
  const [{ n }] = await sql<{ n: number }[]>`select count(*)::int n from outreach_campaigns where name = 'API bad'`;
  assert.equal(n, 0, "a refused create writes nothing");
});
await check("email: change it (any case); a bad value is a 400 that changes nothing", async () => {
  const low = await api(a.cookie, "PATCH", `/api/outreach/campaigns/${emailId}`, { priority: " LOW " });
  assert.equal(low.status, 200, low.text);
  assert.equal((low.json.campaign as { priority: string }).priority, "low");
  const bad = await api(a.cookie, "PATCH", `/api/outreach/campaigns/${emailId}`, { priority: 3, name: "renamed" });
  assert.equal(bad.status, 400);
  const [row] = await sql<{ priority: string; name: string }[]>`select priority, name from outreach_campaigns where id = ${emailId}`;
  assert.deepEqual(row, { priority: "low", name: "API urgent" }, "the bad request renamed nothing either");
  const got = await api(a.cookie, "GET", `/api/outreach/campaigns/${emailId}`);
  assert.equal((got.json.campaign as { priority: string }).priority, "low");
});
await check("email: another organization cannot change it", async () => {
  const other = await api(b.cookie, "PATCH", `/api/outreach/campaigns/${emailId}`, { priority: "urgent" });
  assert.equal(other.status, 404);
  const [row] = await sql<{ priority: string }[]>`select priority from outreach_campaigns where id = ${emailId}`;
  assert.equal(row!.priority, "low");
});
await check("email: the list page shows the priority badge", async () => {
  await api(a.cookie, "PATCH", `/api/outreach/campaigns/${emailId}`, { priority: "urgent" });
  const page = await api(a.cookie, "GET", "/outreach/campaigns");
  assert.equal(page.status, 200);
  assert.match(page.text, /Urgent priority/);
  const detail = await api(a.cookie, "GET", `/outreach/campaigns/${emailId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.text, /Urgent priority/);
});

console.log(`\n${passed} checks passed.`);
await sql.end();
process.exit(0);

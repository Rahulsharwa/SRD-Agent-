/**
 * Social Media UI check with fixture data: seeds a throwaway organization
 * (fake Baserow served on BASEROW_FIXTURE_PORT, fake Zernio in-process),
 * signs a throwaway owner in, and loads every Social Media page and API from
 * a running dev server, checking what each renders. Optional screenshots
 * come from headless Chrome in a temporary profile — never your own browser
 * session. Clears the social data it adds; the fixture organization
 * (slug social-ui-fixture) and its owner (social-ui@example.test) stay.
 *
 * The server under test must accept the fake Baserow's origin, and must not
 * be a production build (dev mode starts no sending engines):
 *
 *   NEXT_DIST_DIR=.next-social-fixture BASEROW_LOCAL_ORIGIN=http://127.0.0.1:18080 \
 *     PAUSE_GRID_WORKER=true npx next dev --hostname 127.0.0.1 --port 3100
 *   BASE_URL=http://127.0.0.1:3100 bun run --conditions=react-server scripts/e2e/social-ui.ts [--screenshots <dir>]
 *
 * No request goes to Baserow, Zernio or any platform. Refuses a non-local DATABASE_URL.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, like } from "drizzle-orm";
import { hashPassword } from "better-auth/crypto";
import { DEFAULT_DISPATCH_FIELDS } from "@/lib/social/mapping";
import { CONTENT_TABLE, DISPATCH_TABLE, fakeBaserow, fakeZernio } from "../../tests/fixtures/social/fakes";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}
const BASE = (process.env.BASE_URL ?? "http://127.0.0.1:3100").replace(/\/$/, "");
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(BASE)) {
  console.error("Refusing to run: BASE_URL must be a local dev server.");
  process.exit(1);
}
const PORT = Number(process.env.BASEROW_FIXTURE_PORT ?? 18080);
const BASEROW_ORIGIN = `http://127.0.0.1:${PORT}`;
process.env.BASEROW_LOCAL_ORIGIN = BASEROW_ORIGIN;
const shotsAt = process.argv.indexOf("--screenshots");
const SHOTS = shotsAt > 0 ? process.argv[shotsAt + 1] : null;

const { db } = await import("@/lib/db");
const { accounts: authAccounts, members, organizations, sessions, users } = await import("@/lib/auth/schema");
const { gridProviders } = await import("@/lib/grid/schema");
const { runInOrganization } = await import("@/lib/tenancy/scope");
const schema = await import("@/lib/social/schema");
const settings = await import("@/lib/social/settings.server");
const socialAccountsLib = await import("@/lib/social/accounts.server");
const posts = await import("@/lib/social/posts.server");
const publisher = await import("@/lib/social/publisher.server");
const outbox = await import("@/lib/social/outbox.server");
const { zernioClient } = await import("@/lib/social/zernio");

const fb = fakeBaserow();
const fz = fakeZernio();
const baserowServer = Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(request) {
    const body = request.method === "GET" ? undefined : await request.text();
    return fb.fetch(request.url, { method: request.method, body });
  },
});

const stamp = Date.now().toString(36);
const ZERNIO_KEY = `sk_ui${"9f8e".repeat(8)}`;
const BASEROW_TOKEN = `uiBaserowToken${stamp}ABCDEFGHIJ`;

// One standing fixture organization and owner, reused by every run (like the
// tenancy e2e's organization B): deleting an organization fights the guards on
// the CRM defaults a page view creates, so each run clears only what it adds.
const email = "social-ui@example.test";
const password = `social-ui-${stamp}-password`;
await db.delete(users).where(like(users.email, "social-ui+%@example.test")); // older per-run users
let [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
if (!user) [user] = await db.insert(users).values({ name: "Priya Fixture", email, emailVerified: true }).returning();
await db.delete(authAccounts).where(eq(authAccounts.userId, user.id));
await db.insert(authAccounts).values({ accountId: user.id, providerId: "credential", userId: user.id, password: await hashPassword(password) });
let [org] = await db.select().from(organizations).where(like(organizations.slug, "social-ui-%")).limit(1);
if (!org) [org] = await db.insert(organizations).values({ name: "Social UI fixture", slug: "social-ui-fixture" }).returning();
else [org] = await db.update(organizations).set({ name: "Social UI fixture", slug: "social-ui-fixture" }).where(eq(organizations.id, org.id)).returning();
await db.delete(members).where(eq(members.organizationId, org.id));
await db.insert(members).values({ organizationId: org.id, userId: user.id, role: "owner" });
await clearSocial(org.id);

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

function cookiesFrom(res: Response, previous = ""): string {
  const jar = new Map(previous.split("; ").filter(Boolean).map((c) => [c.split("=")[0], c] as const));
  for (const c of res.headers.getSetCookie()) jar.set(c.split(";")[0].split("=")[0], c.split(";")[0]);
  return [...jar.values()].join("; ");
}

console.log(`Social Media UI check against ${BASE}`);
try {
  // Seed: connections, mapping, schedule, accounts, reviews, publishing outcomes, analytics.
  const now = new Date();
  await runInOrganization(org.id, async () => {
    await settings.saveBaserowConnection({ origin: BASEROW_ORIGIN, token: BASEROW_TOKEN });
    await settings.saveZernioConnection({ apiKey: ZERNIO_KEY }, fz.fetch);
    const mapping = (await settings.loadSocialSettings()).mapping;
    const result = await settings.saveTableAndMapping({ tableId: CONTENT_TABLE, mapping: { ...mapping, dispatchTable: { tableId: DISPATCH_TABLE, fields: DEFAULT_DISPATCH_FIELDS } } });
    assert.equal(result.writable, true, JSON.stringify(result.problems));
    await settings.saveSchedule({ timeZone: "Asia/Kolkata", slots: ["10:00", "18:00"], autoPost: false }, email);
    const list = await socialAccountsLib.syncAccounts(fz.fetch);
    const id = (zernioId: string) => list.find((a) => a.zernioAccountId === zernioId)!.id;
    const baserow = (await settings.baserowClient())!;
    const actor = { userId: user.id, name: user.name };
    await posts.reviewPost(baserow, actor, 10, { action: "approve", accountIds: [id("z_ig_1"), id("z_li_1"), id("z_x_1"), id("z_gbp_1")], feedback: "Looks good" }, now);
    await posts.reviewPost(baserow, actor, 11, { action: "request_changes", feedback: "Shorten the LinkedIn caption and add the event date." }, now);
    const deps = { baserow, zernio: zernioClient(ZERNIO_KEY, { fetch: fz.fetch }) };
    const record10 = await posts.listPosts(baserow, now).then((p) => p.posts.find((x) => x.recordId === 10)!);
    for (const dispatch of record10.dispatches) {
      if (dispatch.platform === "twitter") fz.state.nextCreate.push("platform-fail");
      await publisher.publishDispatch(deps, dispatch.id, "manual", now);
    }
    await publisher.refreshAnalytics(deps, { force: true }, now);
    await outbox.flushOutbox(baserow, now);
  });
  assert.equal(fz.state.creates, 4, "four fake posts, one per dispatch");

  // Sign in through the real auth routes and make the fixture organization active.
  const signIn = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST", headers: { "content-type": "application/json", origin: BASE }, body: JSON.stringify({ email, password }), redirect: "manual",
  });
  assert.ok(signIn.ok, `sign-in failed (${signIn.status}) ${await signIn.text()}`);
  let cookie = cookiesFrom(signIn);
  const active = await fetch(`${BASE}/api/auth/organization/set-active`, {
    method: "POST", headers: { "content-type": "application/json", origin: BASE, cookie }, body: JSON.stringify({ organizationId: org.id }), redirect: "manual",
  });
  assert.ok(active.ok, `set-active failed (${active.status})`);
  cookie = cookiesFrom(active, cookie);

  const pages: Record<string, string> = {};
  const page = async (path: string) => {
    const res = await fetch(`${BASE}${path}`, { headers: { cookie }, redirect: "manual" });
    assert.equal(res.status, 200, `${path} answered ${res.status} ${res.headers.get("location") ?? ""}`);
    const html = await res.text();
    pages[path] = html;
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      writeFileSync(join(SHOTS, `${path.replace(/\W+/g, "_")}.html`), html);
    }
    assert.ok(!html.includes(ZERNIO_KEY) && !html.includes(BASEROW_TOKEN), `${path} leaks a secret`);
    return html.replace(/<!-- -->/g, "");
  };

  await check("Settings → Social Media: masked secrets, validated mapping, accounts with IDs and actions", async () => {
    const html = await page("/settings/social-media");
    for (const text of ["Rotate the Zernio key", "sk_…9f8e", "Writes enabled", "Brand IG", "z_li_2", "Founder", "Make default", "Reconnect", "Disconnect", "Test", "Publishing unavailable", "Pinterest", "Google Business Profile"]) {
      assert.ok(html.includes(text), `missing “${text}”`);
    }
  });

  await check("Social Media → Posts: per-platform previews, review state, dispatch outcomes", async () => {
    const html = await page("/social/posts");
    for (const text of ["Readiness checklist 10", "Instagram caption 10", "Approved", "Changes Requested", "Shorten the LinkedIn caption", "Published", "Failed", "View post", "Temporary platform outage", "Auto-posting is off", "Request changes", "Reject"]) {
      assert.ok(html.includes(text), `missing “${text}”`);
    }
  });

  await check("Schedule & Auto Post: Asia/Kolkata slots, auto-post off", async () => {
    const html = await page("/social/schedule");
    for (const text of ["Asia/Kolkata", "10:00", "18:00", "Auto Post", "Next slots"]) assert.ok(html.includes(text), `missing “${text}”`);
    assert.match(html, /role="switch"[^>]*aria-checked="false"|aria-checked="false"[^>]*role="switch"/);
  });

  await check("Analytics → Social: snapshots, last refreshed, unavailable metrics shown as n/a", async () => {
    const html = await page("/analytics/social");
    for (const text of ["Last refreshed", "By platform", "Instagram", "LinkedIn", "Google Business Profile", "n/a", "No metrics from this platform", "Readiness checklist 10", "Record #10"]) {
      assert.ok(html.includes(text), `missing “${text}”`);
    }
  });

  await check("APIs answer with fixture data and no secrets; an anonymous call is refused", async () => {
    for (const path of ["/api/social/settings", "/api/social/posts", "/api/social/accounts", "/api/social/schedule"]) {
      const res = await fetch(`${BASE}${path}`, { headers: { cookie } });
      const text = await res.text();
      assert.equal(res.status, 200, `${path}: ${res.status}`);
      assert.ok(!text.includes(ZERNIO_KEY) && !text.includes(BASEROW_TOKEN), `${path} leaks a secret`);
    }
    const anonymous = await fetch(`${BASE}/api/social/posts`, { redirect: "manual" });
    assert.ok([401, 307, 302].includes(anonymous.status), `anonymous /api/social/posts answered ${anonymous.status}`);
    const unsigned = await fetch(`${BASE}/api/webhooks/zernio?org=${org.id}`, { method: "POST", body: JSON.stringify({ id: "x", event: "post.published" }) });
    assert.equal(unsigned.status, 401, "an unsigned webhook is refused");
  });

  if (SHOTS) {
    await screenshots(SHOTS, cookie, Object.keys(pages));
  }
  console.log(`\n${passed} checks passed.`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  baserowServer.stop(true);
  await clearSocial(org.id);
  await db.delete(sessions).where(eq(sessions.userId, user.id));
  process.exit(process.exitCode ?? 0);
}

/** Removes every Social Media row and connection of the fixture organization. */
async function clearSocial(organizationId: string) {
  for (const table of [schema.socialAnalyticsSnapshots, schema.socialWebhookEvents, schema.socialOutbox, schema.socialDispatches, schema.socialReviews, schema.socialAccounts, schema.socialSettings]) {
    await db.delete(table).where(eq(table.organizationId, organizationId));
  }
  await db.delete(gridProviders).where(and(eq(gridProviders.organizationId, organizationId), like(gridProviders.key, "social-%")));
}

/** Full-page PNGs from headless Chrome in a throwaway profile, via the DevTools protocol. */
async function screenshots(dir: string, cookieHeader: string, paths: string[]) {
  const chrome = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const profile = mkdtempSync(join(tmpdir(), "social-ui-chrome-"));
  const debugPort = 9333;
  const proc = spawn(chrome, ["--headless=new", `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--hide-scrollbars", "about:blank"], { stdio: "ignore" });
  try {
    let target: { webSocketDebuggerUrl: string } | undefined;
    for (let i = 0; i < 50 && !target; i++) {
      await Bun.sleep(200);
      target = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((r) => r.json() as Promise<{ type: string; webSocketDebuggerUrl: string }[]>).then((l) => l.find((t) => t.type === "page")).catch(() => undefined);
    }
    if (!target) throw new Error("Headless Chrome did not start.");
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let nextId = 1;
    const pending = new Map<number, (value: { result?: Record<string, unknown>; error?: unknown }) => void>();
    const events: ((message: { method?: string }) => void)[] = [];
    ws.onmessage = (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id && pending.has(message.id)) pending.get(message.id)!(message);
      else events.forEach((listener) => listener(message));
    };
    const send = (method: string, params: Record<string, unknown> = {}) => new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, (m) => (m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result ?? {})));
      ws.send(JSON.stringify({ id, method, params }));
    });
    await send("Page.enable");
    await send("Network.enable");
    const url = new URL(BASE);
    for (const pair of cookieHeader.split("; ")) {
      const [name, ...value] = pair.split("=");
      await send("Network.setCookie", { name, value: value.join("="), domain: url.hostname, path: "/", httpOnly: true });
    }
    for (const width of [1280, 390]) {
      await send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
      for (const path of paths) {
        const loaded = new Promise<void>((resolve) => events.push((m) => m.method === "Page.loadEventFired" && resolve()));
        await send("Page.navigate", { url: `${BASE}${path}` });
        await loaded;
        await Bun.sleep(1500); // hydration and fonts
        const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true }) as { data: string };
        const file = join(dir, `${path.replace(/\W+/g, "_")}-${width}.png`);
        writeFileSync(file, Buffer.from(data, "base64"));
        console.log(`    screenshot ${file}`);
      }
    }
    ws.close();
  } finally {
    proc.kill();
    rmSync(profile, { recursive: true, force: true });
  }
}

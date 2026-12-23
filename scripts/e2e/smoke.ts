/**
 * Smoke test of a running server (the CI staging stack, a fresh deploy):
 * the few things that must work before anything else is worth testing.
 *
 *   BASE_URL=http://localhost:3000 bun run scripts/e2e/smoke.ts
 *   SMOKE_EMAIL / SMOKE_PASSWORD  sign in and load the main pages (optional)
 *   SMOKE_MINIMAL=1               liveness, the sign-in page and the API
 *                                 refusals only (an older image in the
 *                                 migration-compatibility check)
 *
 * Read-only: it signs in and loads pages, and never changes data. No
 * database access, so it can point at any server you are allowed to test.
 */
import assert from "node:assert/strict";

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const minimal = Boolean(process.env.SMOKE_MINIMAL);
let passed = 0;

async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

const get = (path: string, init: RequestInit = {}) => fetch(`${BASE}${path}`, { redirect: "manual", ...init });

function cookiesFrom(res: Response, previous = ""): string {
  const jar = new Map(previous.split("; ").filter(Boolean).map((pair) => [pair.split("=")[0], pair] as const));
  for (const header of res.headers.getSetCookie()) {
    const pair = header.split(";")[0];
    jar.set(pair.split("=")[0], pair);
  }
  return [...jar.values()].join("; ");
}

async function main() {
  console.log(`Smoke test of ${BASE}`);
  await check("liveness answers", async () => {
    const res = await get("/api/health/live");
    assert.equal(res.status, 200);
  });
  if (!minimal) {
    await check("readiness answers ready (database, schema, workers)", async () => {
      const res = await get("/api/health/ready");
      const body = await res.json() as { status: string; checks: unknown };
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.equal(body.status, "ready");
    });
  }
  await check("the sign-in page renders", async () => {
    const res = await get("/sign-in");
    assert.equal(res.status, 200);
    assert.match(await res.text(), /<html/i);
  });
  await check("a signed-out visit to the app is sent to sign in", async () => {
    const res = await get("/outreach/campaigns");
    assert.ok([302, 303, 307, 308].includes(res.status), `answered ${res.status}`);
  });
  await check("the public API refuses a request without a key", async () => {
    const res = await get("/api/v1/campaigns");
    assert.equal(res.status, 401);
  });
  await check("the MCP server refuses a request without a token", async () => {
    const res = await get("/api/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    assert.equal(res.status, 401);
  });

  const email = process.env.SMOKE_EMAIL;
  const password = process.env.SMOKE_PASSWORD;
  if (!minimal && email && password) {
    let cookie = "";
    await check("signing in works", async () => {
      const res = await get("/api/auth/sign-in/email", { method: "POST", headers: { "content-type": "application/json", origin: BASE },
        body: JSON.stringify({ email, password }) });
      assert.ok(res.ok, `sign-in answered ${res.status}`);
      cookie = cookiesFrom(res);
    });
    for (const path of ["/outreach/campaigns", "/leads", "/crm", "/settings"]) {
      await check(`${path} loads for a signed-in member`, async () => {
        let res = await get(path, { headers: { cookie } });
        // A first visit may pick the active organization and come back.
        for (let hops = 0; hops < 3 && [302, 303, 307, 308].includes(res.status); hops++) {
          const location = res.headers.get("location") ?? "";
          assert.ok(!/sign-in|login/.test(location), `${path} sent a signed-in member to ${location}`);
          cookie = cookiesFrom(res, cookie);
          res = await get(location.startsWith("http") ? new URL(location).pathname + new URL(location).search : location, { headers: { cookie } });
        }
        assert.equal(res.status, 200, `${path} answered ${res.status}`);
      });
    }
  }
  console.log(`\n${passed} checks passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { baserowClient, BaserowError, baserowOriginOrThrow } from "./client";
import { createConnectionInput, credentialHint, defaultQuotaGroup, healthAfter, parseAuth, updateConnectionInput } from "./connections";
import { allowedBaserowOrigins, parseBaserowOrigin } from "./origin";
import { socialBaserow, socialBaserowOrigin } from "@/lib/social/baserow";

const TOKEN = "abcDEF1234567890abcDEF1234567890";
const ENV = { BASEROW_LOCAL_ORIGIN: "http://localhost:8080", BASEROW_ALLOWED_ORIGINS: "https://baserow.example.com, https://br.acme.io/" };

describe("origin allow-list", () => {
  test("accepts Cloud, local and listed origins, normalized", () => {
    assert.deepEqual(parseBaserowOrigin("https://api.baserow.io/", ENV), { ok: true, origin: "https://api.baserow.io", deployment: "cloud" });
    assert.deepEqual(parseBaserowOrigin("http://localhost:8080", ENV), { ok: true, origin: "http://localhost:8080", deployment: "self_hosted" });
    assert.equal(parseBaserowOrigin("https://br.acme.io", ENV).ok, true);
    assert.equal(allowedBaserowOrigins(ENV).has("https://br.acme.io"), true);
  });

  test("localhost is allowed only when BASEROW_LOCAL_ORIGIN names it (Cloud is the default)", () => {
    assert.equal(parseBaserowOrigin("http://localhost:8080", {}).ok, false);
    assert.equal(allowedBaserowOrigins({}).size, 1);
    assert.equal(parseBaserowOrigin("https://api.baserow.io", {}).ok, true);
    assert.equal(parseBaserowOrigin("http://localhost:8080", { BASEROW_LOCAL_ORIGIN: "http://localhost:8080/" }).ok, true);
  });

  test("rejects anything else, and anything that could carry or redirect a credential", () => {
    for (const value of [
      "https://evil.example.com", "https://api.baserow.io.evil.com", "https://api.baserow.io/api/", "https://user:pw@api.baserow.io",
      "https://api.baserow.io/?next=https://evil.com", "https://api.baserow.io/#x", "ftp://api.baserow.io", "http://api.baserow.io",
    ]) assert.equal(parseBaserowOrigin(value, ENV).ok, false, value);
    for (const value of ["", "not a url", 42, null, "x".repeat(600)]) assert.deepEqual(parseBaserowOrigin(value, ENV), { ok: false, reason: "invalid" });
  });

  test("the Social and Imported Leads checks use the same list", () => {
    assert.equal(socialBaserowOrigin("https://api.baserow.io/"), "https://api.baserow.io");
    assert.throws(() => socialBaserowOrigin("https://evil.example.com"), BaserowError);
    assert.throws(() => baserowOriginOrThrow("https://evil.example.com"), /api\.baserow\.io/);
    assert.equal(socialBaserow, baserowClient);
  });
});

describe("inputs and pure rules", () => {
  test("credentials", () => {
    assert.deepEqual(parseAuth({ origin: "x", authMethod: "token", token: ` ${TOKEN} ` }), { kind: "token", token: TOKEN });
    assert.match((parseAuth({ origin: "x", authMethod: "token", token: "has space" }) as { error: string }).error, /token/);
    assert.match((parseAuth({ origin: "x", authMethod: "token" }) as { error: string }).error, /Enter/);
    assert.match((parseAuth({ origin: "x", authMethod: "password", email: "a@b.co" }) as { error: string }).error, /password/);
    assert.match((parseAuth({ origin: "x", authMethod: "password", email: "nope", password: "p" }) as { error: string }).error, /email/);
  });

  test("hints never reveal a usable secret", () => {
    const hint = credentialHint({ kind: "token", token: TOKEN })!;
    assert.equal(hint, "abc…7890");
    assert.ok(!hint.includes(TOKEN.slice(3, -4)));
    assert.equal(credentialHint({ kind: "password", email: "a@b.co", password: "hunter2hunter2" }), "••••••••");
  });

  test("unknown fields are refused (no smuggled config)", () => {
    assert.equal(createConnectionInput.safeParse({ name: "A", origin: "https://api.baserow.io", token: TOKEN, providerKey: "social-baserow" }).success, false);
    assert.equal(updateConnectionInput.safeParse({ organizationId: "x" }).success, false);
    assert.equal(updateConnectionInput.safeParse({ makeDefault: false }).success, false);
  });

  test("quota group defaults and health", () => {
    assert.deepEqual(defaultQuotaGroup("https://api.baserow.io"), { name: "Baserow Cloud", scope: "account" });
    assert.deepEqual(defaultQuotaGroup("http://localhost:8080"), { name: "Self-hosted localhost:8080", scope: "instance" });
    assert.equal(healthAfter(true, null), "healthy");
    assert.equal(healthAfter(false, 401), "auth_failed");
    assert.equal(healthAfter(false, 400), "auth_failed");
    assert.equal(healthAfter(false, 503), "failing");
    assert.equal(healthAfter(false, null), "failing");
  });
});

describe("shared client", () => {
  const recorder = (respond: (url: string, init?: RequestInit) => Response | Promise<Response>) => {
    const calls: { url: string; auth: string | null; redirect?: RequestRedirect }[] = [];
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push({ url, auth: new Headers(init?.headers).get("authorization"), redirect: init?.redirect });
      return respond(url, init);
    };
    return { calls, fetch };
  };

  test("sends the token only to its own origin, never following redirects", async () => {
    const r = recorder(() => new Response(JSON.stringify([]), { status: 200 }));
    const client = baserowClient("https://api.baserow.io", TOKEN, { fetch: r.fetch });
    await client.checkToken();
    await client.tables();
    assert.equal(r.calls.length, 2);
    for (const call of r.calls) {
      assert.ok(call.url.startsWith("https://api.baserow.io/api/"));
      assert.equal(call.auth, `Token ${TOKEN}`);
      assert.equal(call.redirect, "error");
    }
  });

  test("an unsupported origin is refused before any request", () => {
    const r = recorder(() => new Response("{}"));
    assert.throws(() => baserowClient("https://evil.example.com", TOKEN, { fetch: r.fetch }), BaserowError);
    assert.equal(r.calls.length, 0);
  });

  test("invalid credentials give a safe error", async () => {
    const r = recorder(() => new Response(`{"detail":"bad token ${TOKEN}"}`, { status: 401 }));
    const error = await baserowClient("https://api.baserow.io", TOKEN, { fetch: r.fetch }).checkToken().catch((e: unknown) => e);
    assert.ok(error instanceof BaserowError);
    assert.equal(error.status, 401);
    assert.ok(!error.message.includes(TOKEN));
    const signIn = recorder(() => new Response(`{"error":"ERROR_INVALID_CREDENTIALS"}`, { status: 400 }));
    const password = "S3cret-pass-word!";
    const loginError = await baserowClient("https://api.baserow.io", { kind: "password", email: "a@b.co", password }, { fetch: signIn.fetch })
      .checkToken().catch((e: unknown) => e);
    assert.ok(loginError instanceof BaserowError);
    assert.match(loginError.message, /rejected that email and password/);
    assert.equal(loginError.status, 401, "a refused sign-in (Baserow answers 400) is an authentication failure, so the sync blocks instead of dead-lettering");
    assert.ok(!loginError.message.includes(password));
  });

  test("upstream error bodies are redacted", async () => {
    const r = recorder(() => new Response(`internal error token=${TOKEN} Token ${TOKEN}`, { status: 500 }));
    const error = await baserowClient("https://api.baserow.io", TOKEN, { fetch: r.fetch }).tables().catch((e: unknown) => e);
    assert.ok(error instanceof BaserowError);
    assert.ok(!error.message.includes(TOKEN), error.message);
  });

  test("Baserow unavailable is a BaserowError, not a crash", async () => {
    const r = recorder(() => { throw new Error(`connect ECONNREFUSED with ${TOKEN}`); });
    const error = await baserowClient("https://api.baserow.io", TOKEN, { fetch: r.fetch }).checkToken().catch((e: unknown) => e);
    assert.ok(error instanceof BaserowError);
    assert.equal(error.message, "Baserow did not respond.");
    assert.equal(error.status, null);
  });
});

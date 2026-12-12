/**
 * Baserow connections (Phase 1, docs/baserow-cloud/plan.md) end to end, on a
 * local disposable database, with a fake Baserow: global fetch throws for the
 * whole run, so nothing reaches a live service.
 *
 *   bun run --conditions=react-server scripts/e2e/baserow-connections.ts
 *   (or: node --conditions=react-server --env-file=.env.local --import tsx scripts/e2e/baserow-connections.ts)
 *
 * Needs the tables (scripts/create-baserow-connection-tables.ts). Creates two
 * organizations, removes everything it made, refuses a non-local DATABASE_URL.
 */
import assert from "node:assert/strict";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}

globalThis.fetch = (async (input: unknown) => {
  throw new Error(`Live network call attempted in a test: ${String(input).split("?")[0]}`);
}) as unknown as typeof fetch;

const CLOUD = "https://api.baserow.io";
// A self-hosted origin for the fixtures; the server allows localhost only when it is named.
process.env.BASEROW_LOCAL_ORIGIN ??= "http://localhost:8080";
const LOCAL = process.env.BASEROW_LOCAL_ORIGIN;
const SECRETS = {
  socialPassword: "Social-Pass-word-123!",
  socialPassword2: "Social-Pass-word-456!",
  importedToken: "impTok000000000000000000000000001",
  importedToken2: "impTok000000000000000000000000002",
  crmToken: "crmTok000000000000000000000000001",
  crmToken2: "crmTok000000000000000000000000002",
  campaignsToken: "cmpTok000000000000000000000000001",
  provisioningPassword: "Prov-Pass-word-789!",
  orgBToken: "orgBTk000000000000000000000000001",
};

/** A fake Baserow: valid tokens and logins are registered; `down` simulates an outage. */
function fakeBaserow() {
  const tokens = new Set<string>();
  const logins = new Map<string, string>();
  const calls: { url: string; auth: string | null }[] = [];
  const state = { down: false };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const auth = new Headers(init?.headers).get("authorization");
    calls.push({ url: input, auth });
    if (state.down) throw new Error("ECONNREFUSED");
    const path = new URL(input).pathname;
    if (path === "/api/user/token-auth/") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { email: string; password: string };
      return logins.get(body.email) === body.password ? json({ access_token: `jwt-${body.email}` }) : json({ error: "ERROR_INVALID_CREDENTIALS" }, 400);
    }
    const tokenOk = auth?.startsWith("Token ") && tokens.has(auth.slice(6));
    const jwtOk = auth?.startsWith("JWT jwt-") && logins.has(auth.slice(8));
    if (!tokenOk && !jwtOk) return json({ error: "ERROR_INVALID_TOKEN", detail: `rejected ${auth}` }, 401);
    if (path === "/api/database/tokens/check/") return json({ token: "OK" });
    if (path === "/api/database/tables/all-tables/") return json([{ id: 1, name: "Leads", database_id: 7 }]);
    if (path === "/api/applications/") return json([{ id: 7, name: "Leads CRM", type: "database", tables: [{ id: 1, name: "Leads" }] }]);
    return json({ error: "not found" }, 404);
  };
  return { tokens, logins, calls, state, fetch };
}

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    console.error(`  ✗ ${name}`);
    throw error;
  }
}
async function rejects(promise: Promise<unknown>, pattern: RegExp, status?: number) {
  await assert.rejects(promise, (error: Error & { status?: number }) => {
    assert.match(error.message, pattern);
    if (status !== undefined) assert.equal(error.status, status);
    return true;
  });
}

// Every line the app logs during the run, to prove no secret is ever logged.
const logged: string[] = [];
for (const level of ["log", "info", "warn", "error"] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    original(...args);
  };
}

async function main() {
  const { sql, eq, inArray } = await import("drizzle-orm");
  const { db } = await import("@/lib/db");
  const { organizations } = await import("@/lib/auth/schema");
  const { gridProviders, gridProviderCredentials } = await import("@/lib/grid/schema");
  const { runInOrganization } = await import("@/lib/tenancy/scope");
  const schema = await import("@/lib/baserow/schema");
  const conn = await import("@/lib/baserow/connections.server");
  const social = await import("@/lib/social/settings.server");
  const v2 = await import("@/lib/v2/provider-config");

  const fb = fakeBaserow();
  fb.logins.set("social@example.com", SECRETS.socialPassword);
  fb.logins.set("ops@example.com", SECRETS.provisioningPassword);
  for (const token of [SECRETS.importedToken, SECRETS.crmToken, SECRETS.crmToken2, SECRETS.campaignsToken, SECRETS.orgBToken]) fb.tokens.add(token);
  const opts = { fetch: fb.fetch };
  const outputs: unknown[] = [];
  const keep = <T>(value: T) => { outputs.push(value); return value; };

  const tag = crypto.randomUUID().slice(0, 8);
  const [orgA] = await db.insert(organizations).values({ name: `Baserow E2E A ${tag}`, slug: `baserow-e2e-a-${tag}` }).returning();
  const [orgB] = await db.insert(organizations).values({ name: `Baserow E2E B ${tag}`, slug: `baserow-e2e-b-${tag}` }).returning();
  const A = <T>(fn: () => Promise<T>) => runInOrganization(orgA.id, fn);
  const B = <T>(fn: () => Promise<T>) => runInOrganization(orgB.id, fn);

  try {
    console.log("Existing connections");
    // The state before Phase 1: Social's and Imported Leads' rows saved through their own pages.
    await A(() => social.saveBaserowConnection({ origin: CLOUD, authMethod: "password", email: "social@example.com", password: SECRETS.socialPassword }, fb.fetch));
    await A(() => v2.saveProvider("baserow", { secret: SECRETS.importedToken, values: { origin: LOCAL, workspace: "", databaseId: "7", tableId: "1" } }));

    let socialConn: Awaited<ReturnType<typeof conn.getBaserowConnection>>;
    let importedConn: typeof socialConn;
    await check("registers Social's and Imported Leads' rows as connections (idempotent)", async () => {
      await A(() => conn.ensureBaserowConnections());
      await A(() => conn.ensureBaserowConnections());
      const list = keep(await A(() => conn.listBaserowConnections()));
      assert.equal(list.connections.length, 2);
      socialConn = list.connections.find((c) => c.storage === "social")!;
      importedConn = list.connections.find((c) => c.storage === "imported_leads")!;
      assert.equal(socialConn.purpose, "social");
      assert.equal(socialConn.isDefault, false);
      assert.equal(socialConn.authMethod, "password");
      assert.equal(socialConn.accountEmail, "social@example.com");
      assert.equal(importedConn.isDefault, true);
      assert.equal(importedConn.deployment, LOCAL === CLOUD ? "cloud" : "self_hosted");
      assert.equal(importedConn.keyHint, "imp…0001");
      assert.equal(importedConn.keyVersion, 1);
      const versions = await A(() => conn.credentialHistory(importedConn.id));
      assert.deepEqual(versions.map((v) => v.source), ["backfill"]);
    });

    await check("existing Social and Imported Leads readers still work unchanged", async () => {
      const client = await A(() => social.baserowClient(fb.fetch));
      assert.ok(client);
      assert.equal(client.origin, CLOUD);
      await client.checkToken();
      const imported = await A(() => v2.loadProviderConnection("baserow"));
      assert.equal(imported?.secret, SECRETS.importedToken);
      assert.equal(imported?.values.tableId, "1");
      const status = keep(await A(() => social.testBaserowConnection(fb.fetch)));
      assert.equal(status.ok, true);
    });

    console.log("Multiple connections, defaults, quota groups");
    let crm: typeof socialConn;
    let campaigns: typeof socialConn;
    let provisioning: typeof socialConn;
    await check("several connections under one organization", async () => {
      crm = keep(await A(() => conn.createBaserowConnection({ name: "CRM", origin: `${CLOUD}/`, authMethod: "token", token: SECRETS.crmToken }, "Asha Admin", opts)));
      campaigns = keep(await A(() => conn.createBaserowConnection({ name: "Campaigns", origin: CLOUD, token: SECRETS.campaignsToken }, "Asha Admin", opts)));
      provisioning = keep(await A(() => conn.createBaserowConnection({
        name: "Provisioning", purpose: "provisioning", origin: CLOUD, authMethod: "password", email: "ops@example.com", password: SECRETS.provisioningPassword,
      }, "Asha Admin", opts)));
      const list = await A(() => conn.listBaserowConnections());
      assert.equal(list.connections.length, 5);
      assert.equal(crm.status, "healthy");
      assert.equal(crm.origin, CLOUD);
      assert.equal(crm.isDefault, false, "an existing default is kept");
      await rejects(A(() => conn.createBaserowConnection({ name: "crm", origin: CLOUD, token: SECRETS.crmToken2 }, "x", opts)), /already exists/, 409);
    });

    await check("connections on one Cloud account share one quota group (8 slots)", async () => {
      const list = await A(() => conn.listBaserowConnections());
      const cloud = list.quotaGroups.find((g) => g.origin === CLOUD)!;
      assert.equal(cloud.maxConcurrency, 8);
      assert.equal(cloud.connections, 4, "Social, CRM, Campaigns and Provisioning");
      for (const c of list.connections.filter((c) => c.origin === CLOUD)) assert.equal(c.quotaGroup.id, cloud.id);
      assert.equal(list.quotaGroups.filter((g) => g.origin === CLOUD).length, 1);
    });

    await check("quota groups are configurable and keep to one instance", async () => {
      const second = keep(await A(() => conn.createQuotaGroup({ name: "Second Cloud account", origin: CLOUD, maxConcurrency: 4 })));
      const moved = await A(() => conn.updateBaserowConnection(campaigns.id, { quotaGroupId: second.id }, "Asha Admin", opts));
      assert.equal(moved.quotaGroup.id, second.id);
      assert.equal(moved.quotaGroup.maxConcurrency, 4);
      const updated = await A(() => conn.updateQuotaGroup(second.id, { maxConcurrency: 6 }));
      assert.equal(updated.maxConcurrency, 6);
      assert.equal(updated.connections, 1);
      const local = (await A(() => conn.listBaserowConnections())).quotaGroups.find((g) => g.origin === LOCAL)!;
      await rejects(A(() => conn.updateBaserowConnection(crm.id, { quotaGroupId: local.id }, "x", opts)), /one Baserow instance/);
      await rejects(A(() => conn.updateQuotaGroup(second.id, { maxConcurrency: 0 })), /./);
      // The database refuses it too.
      await assert.rejects(db.execute(sql`UPDATE baserow_connections SET quota_group_id = ${local.id} WHERE id = ${crm.id}`));
    });

    await check("default selection and replacement", async () => {
      const made = await A(() => conn.setDefaultBaserowConnection(crm.id));
      assert.equal(made.isDefault, true);
      const list = await A(() => conn.listBaserowConnections());
      assert.deepEqual(list.connections.filter((c) => c.isDefault).map((c) => c.id), [crm.id]);
      await rejects(A(() => conn.setDefaultBaserowConnection(socialConn.id)), /general/);
      await rejects(A(() => conn.setDefaultBaserowConnection(provisioning.id)), /general/);
      const viaPatch = await A(() => conn.updateBaserowConnection(campaigns.id, { makeDefault: true }, "Asha Admin", opts));
      assert.equal(viaPatch.isDefault, true);
      assert.equal((await A(() => conn.getBaserowConnection(crm.id))).isDefault, false);
    });

    await check("concurrent default changes leave exactly one default", async () => {
      const ids = [crm.id, campaigns.id, importedConn.id];
      await Promise.all(Array.from({ length: 15 }, (_, i) => A(() => conn.setDefaultBaserowConnection(ids[i % 3]))));
      const rows = await db.select({ id: schema.baserowConnections.id }).from(schema.baserowConnections)
        .where(sql`${schema.baserowConnections.organizationId} = ${orgA.id} AND ${schema.baserowConnections.isDefault}`);
      assert.equal(rows.length, 1);
      // A direct second default is refused by the database.
      await assert.rejects(db.execute(sql`UPDATE baserow_connections SET is_default = true WHERE organization_id = ${orgA.id} AND purpose = 'general'`));
      await A(() => conn.setDefaultBaserowConnection(crm.id));
    });

    console.log("Social Media stays independent; workspace assignment");
    await check("Social's connection serves Social; other purposes get the default", async () => {
      assert.equal((await A(() => conn.connectionForPurpose("social")))?.id, socialConn.id);
      assert.equal((await A(() => conn.connectionForPurpose("leads_crm")))?.id, crm.id);
      await rejects(A(() => conn.assignBaserowWorkspace({ purpose: "leads_crm", connectionId: socialConn.id })), /Social Media workspace only/);
      await rejects(A(() => conn.assignBaserowWorkspace({ purpose: "social", connectionId: provisioning.id })), /general or Social/);
      await rejects(A(() => conn.updateBaserowConnection(socialConn.id, { purpose: "general" }, "x", opts)), /purpose is fixed/);
    });

    await check("workspace-specific connection assignment", async () => {
      const ws = keep(await A(() => conn.assignBaserowWorkspace({ purpose: "campaigns", connectionId: campaigns.id, baserowWorkspaceId: 101, databaseId: 202 })));
      assert.equal(ws.connectionId, campaigns.id);
      assert.equal((await A(() => conn.connectionForPurpose("campaigns")))?.id, campaigns.id);
      const again = await A(() => conn.assignBaserowWorkspace({ purpose: "campaigns", connectionId: crm.id }));
      assert.equal(again.id, ws.id, "one row per purpose");
      assert.equal((await A(() => conn.connectionForPurpose("campaigns")))?.id, crm.id);
      await A(() => conn.assignBaserowWorkspace({ purpose: "campaigns", connectionId: campaigns.id, baserowWorkspaceId: 101 }));
    });

    console.log("Credential rotation and history");
    await check("rotation adds a version and revokes the previous one", async () => {
      const rotated = keep(await A(() => conn.updateBaserowConnection(crm.id, { credentials: { origin: CLOUD, authMethod: "token", token: SECRETS.crmToken2 } }, "Ravi Admin", opts)));
      assert.equal(rotated.keyVersion, 2);
      assert.equal(rotated.keyHint, "crm…0002");
      const versions = keep(await A(() => conn.credentialHistory(crm.id)));
      assert.deepEqual(versions.map((v) => [v.version, v.source, v.changedBy, Boolean(v.revokedAt)]), [[2, "rotated", "Ravi Admin", false], [1, "created", "Asha Admin", true]]);
      const client = await A(() => conn.baserowClientFor(crm.id, opts));
      await client.checkToken();
      assert.equal(fb.calls.at(-1)?.auth, `Token ${SECRETS.crmToken2}`);
    });

    await check("rotating Social's and Imported Leads' connections keeps their own pages working", async () => {
      fb.logins.set("social@example.com", SECRETS.socialPassword2);
      await A(() => conn.updateBaserowConnection(socialConn.id, { credentials: { origin: CLOUD, authMethod: "password", email: "social@example.com", password: SECRETS.socialPassword2 } }, "Ravi Admin", opts));
      const client = await A(() => social.baserowClient(fb.fetch));
      await client!.checkToken();
      const status = await A(() => social.connectionStatus("baserow"));
      assert.equal(status.values.email, "social@example.com");
      fb.tokens.add(SECRETS.importedToken2);
      await A(() => conn.updateBaserowConnection(importedConn.id, { credentials: { origin: LOCAL, authMethod: "token", token: SECRETS.importedToken2 } }, "Ravi Admin", opts));
      const imported = await A(() => v2.loadProviderConnection("baserow"));
      assert.equal(imported?.secret, SECRETS.importedToken2);
      assert.equal(imported?.values.tableId, "1", "same instance: table choice kept");
      await rejects(A(() => conn.updateBaserowConnection(importedConn.id, { credentials: { origin: LOCAL, authMethod: "password", email: "a@b.co", password: "x" } }, "x", opts)), /database token/);
    });

    await check("a save in the older Social page becomes a new version", async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await A(() => social.saveBaserowConnection({ origin: CLOUD, authMethod: "password", email: "social@example.com", password: SECRETS.socialPassword2 }, fb.fetch));
      const versions = await A(() => conn.credentialHistory(socialConn.id));
      assert.deepEqual(versions.map((v) => v.source), ["legacy_settings", "rotated", "backfill"]);
      assert.equal(versions.filter((v) => !v.revokedAt).length, 1);
    });

    console.log("Failures");
    await check("invalid credentials give a safe error and save nothing", async () => {
      const before = (await A(() => conn.listBaserowConnections())).connections.length;
      await rejects(A(() => conn.createBaserowConnection({ name: "Bad", origin: CLOUD, token: "badTok000000000000000000000000001" }, "x", opts)), /rejected the token/, 400);
      await rejects(A(() => conn.createBaserowConnection({ name: "Bad", origin: CLOUD, authMethod: "password", email: "ops@example.com", password: "wrong-password" }, "x", opts)), /rejected that email and password/, 400);
      await rejects(A(() => conn.updateBaserowConnection(crm.id, { credentials: { origin: CLOUD, token: "badTok000000000000000000000000002" } }, "x", opts)), /rejected/);
      assert.equal((await A(() => conn.listBaserowConnections())).connections.length, before);
      assert.equal((await A(() => conn.getBaserowConnection(crm.id))).keyVersion, 2, "a failed rotation keeps the working key");
    });

    await check("Baserow unavailable: clear errors, health recorded, nothing crashes", async () => {
      fb.state.down = true;
      try {
        await rejects(A(() => conn.createBaserowConnection({ name: "Down", origin: CLOUD, token: SECRETS.crmToken }, "x", opts)), /did not respond/, 502);
        const first = keep(await A(() => conn.checkBaserowConnection(crm.id, opts)));
        assert.equal(first.ok, false);
        assert.equal(first.connection.status, "failing");
        const second = await A(() => conn.checkBaserowConnection(crm.id, opts));
        assert.equal(second.connection.consecutiveFailures, 2);
        assert.equal((await A(() => conn.listBaserowConnections())).connections.length > 0, true, "listing never calls Baserow");
      } finally {
        fb.state.down = false;
      }
      const recovered = await A(() => conn.checkBaserowConnection(crm.id, opts));
      assert.equal(recovered.connection.status, "healthy");
      assert.equal(recovered.connection.consecutiveFailures, 0);
      fb.tokens.delete(SECRETS.campaignsToken);
      const revoked = await A(() => conn.checkBaserowConnection(campaigns.id, opts));
      assert.equal(revoked.connection.status, "auth_failed");
      fb.tokens.add(SECRETS.campaignsToken);
    });

    await check("unsupported origins are rejected before any request", async () => {
      const callsBefore = fb.calls.length;
      for (const origin of ["https://evil.example.com", "https://api.baserow.io/api", "https://u:p@api.baserow.io", "http://169.254.169.254"]) {
        await rejects(A(() => conn.createBaserowConnection({ name: `X ${origin.length}`, origin, token: SECRETS.crmToken }, "x", opts)), /Baserow/);
      }
      await rejects(A(() => conn.updateBaserowConnection(crm.id, { credentials: { origin: "https://evil.example.com", token: SECRETS.crmToken2 } }, "x", opts)), /Baserow/);
      await rejects(A(() => conn.createQuotaGroup({ name: "Evil", origin: "https://evil.example.com" })), /Baserow/);
      assert.equal(fb.calls.length, callsBefore);
      for (const call of fb.calls) assert.ok(call.url.startsWith(`${CLOUD}/`) || call.url.startsWith(`${LOCAL}/`), call.url);
    });

    console.log("Disconnecting");
    await check("a native connection disconnects; Social's and Imported Leads' only from their own pages", async () => {
      const gone = keep(await A(() => conn.disconnectBaserowConnection(provisioning.id, "Ravi Admin")));
      assert.equal(gone.status, "disconnected");
      const [row] = await db.select().from(gridProviders).where(eq(gridProviders.key, `baserow-conn-${provisioning.id}`));
      assert.equal(row, undefined, "encrypted credentials removed");
      await rejects(A(() => conn.baserowClientFor(provisioning.id, opts)), /disconnected/, 409);
      const versions = await A(() => conn.credentialHistory(provisioning.id));
      assert.equal(versions[0].source, "revoked");
      assert.equal(versions.every((v) => v.revokedAt), true);
      await rejects(A(() => conn.disconnectBaserowConnection(socialConn.id, "x")), /Social Media settings/, 409);
    });

    await check("disconnecting Social in its own page marks it disconnected; reconnecting reattaches it", async () => {
      await A(() => social.disconnectConnection("baserow"));
      assert.equal((await A(() => conn.getBaserowConnection(socialConn.id))).status, "disconnected");
      assert.equal((await A(() => conn.getBaserowConnection(crm.id))).isDefault, true, "the default is untouched");
      await A(() => social.saveBaserowConnection({ origin: CLOUD, authMethod: "password", email: "social@example.com", password: SECRETS.socialPassword2 }, fb.fetch));
      const back = await A(() => conn.getBaserowConnection(socialConn.id));
      assert.notEqual(back.status, "disconnected");
      assert.equal((await A(() => conn.listBaserowConnections())).connections.filter((c) => c.storage === "social").length, 1);
    });

    console.log("Two organizations");
    await check("organization B sees, reads and changes nothing of A's", async () => {
      const b = keep(await B(() => conn.createBaserowConnection({ name: "CRM", origin: CLOUD, token: SECRETS.orgBToken }, "Bea", opts)));
      assert.equal(b.isDefault, true, "B's first general connection is its default");
      const listB = await B(() => conn.listBaserowConnections());
      assert.deepEqual(listB.connections.map((c) => c.id), [b.id]);
      assert.equal(listB.quotaGroups.length, 1);
      assert.notEqual(listB.quotaGroups[0].id, crm.quotaGroup.id, "quota groups are per organization");
      const attempts: (() => Promise<unknown>)[] = [
        () => conn.getBaserowConnection(crm.id),
        () => conn.credentialHistory(crm.id),
        () => conn.checkBaserowConnection(crm.id, opts),
        () => conn.setDefaultBaserowConnection(crm.id),
        () => conn.updateBaserowConnection(crm.id, { name: "Stolen" }, "x", opts),
        () => conn.updateBaserowConnection(b.id, { quotaGroupId: crm.quotaGroup.id }, "x", opts),
        () => conn.disconnectBaserowConnection(crm.id, "x"),
        () => conn.assignBaserowWorkspace({ purpose: "leads_crm", connectionId: crm.id }),
        () => conn.baserowClientFor(crm.id, opts),
        () => conn.updateQuotaGroup(crm.quotaGroup.id, { maxConcurrency: 1 }),
      ];
      for (const attempt of attempts) await rejects(B(attempt), /not found|not exist/i, 404);
      // A's quota group is refused before B's credentials are sent anywhere.
      const callsBefore = fb.calls.length;
      await rejects(B(() => conn.createBaserowConnection({ name: "Into A", origin: CLOUD, token: SECRETS.orgBToken, quotaGroupId: crm.quotaGroup.id }, "x", opts)), /not exist/i, 404);
      await rejects(B(() => conn.updateBaserowConnection(b.id, { quotaGroupId: crm.quotaGroup.id, credentials: { origin: CLOUD, token: SECRETS.orgBToken } }, "x", opts)), /not exist/i, 404);
      assert.equal(fb.calls.length, callsBefore, "no Baserow call for a refused quota group");
      assert.equal((await A(() => conn.getBaserowConnection(crm.id))).name, "CRM");
      // The database refuses cross-organization references outright.
      await assert.rejects(db.execute(sql`INSERT INTO baserow_workspaces (organization_id, connection_id, purpose, name) VALUES (${orgB.id}, ${crm.id}, 'custom', 'x')`));
      await assert.rejects(db.execute(sql`INSERT INTO baserow_credential_versions (organization_id, connection_id, version, source, auth_method, origin) VALUES (${orgB.id}, ${crm.id}, 99, 'created', 'token', ${CLOUD})`));
      await assert.rejects(db.execute(sql`UPDATE baserow_connections SET quota_group_id = ${crm.quotaGroup.id} WHERE id = ${b.id}`));
      // B's own default does not disturb A's.
      assert.equal((await A(() => conn.listBaserowConnections())).connections.filter((c) => c.isDefault).length, 1);
    });

    console.log("Secrets");
    await check("no secret in any response, error or log line", async () => {
      const text = JSON.stringify(outputs) + JSON.stringify(await A(() => conn.listBaserowConnections())) + logged.join("\n");
      for (const [name, secret] of Object.entries(SECRETS)) assert.ok(!text.includes(secret), `${name} leaked`);
      const columns = await db.execute(sql`SELECT * FROM baserow_connections WHERE organization_id IN (${orgA.id}, ${orgB.id})`);
      const versions = await db.execute(sql`SELECT * FROM baserow_credential_versions WHERE organization_id IN (${orgA.id}, ${orgB.id})`);
      const stored = JSON.stringify(columns) + JSON.stringify(versions);
      for (const [name, secret] of Object.entries(SECRETS)) assert.ok(!stored.includes(secret), `${name} stored in plaintext`);
      const creds = await db.select({ payload: gridProviderCredentials.encryptedPayload }).from(gridProviderCredentials)
        .innerJoin(gridProviders, eq(gridProviders.id, gridProviderCredentials.providerId))
        .where(inArray(gridProviders.organizationId, [orgA.id, orgB.id]));
      for (const { payload } of creds) for (const secret of Object.values(SECRETS)) assert.ok(!payload.includes(secret));
    });

    console.log(`\n${passed} checks passed`);
  } finally {
    for (const orgId of [orgA.id, orgB.id]) {
      await db.execute(sql`DELETE FROM baserow_credential_versions WHERE organization_id = ${orgId}`);
      await db.execute(sql`DELETE FROM baserow_workspaces WHERE organization_id = ${orgId}`);
      await db.execute(sql`DELETE FROM baserow_connections WHERE organization_id = ${orgId}`);
      await db.execute(sql`DELETE FROM baserow_quota_groups WHERE organization_id = ${orgId}`);
      await db.execute(sql`DELETE FROM social_settings WHERE organization_id = ${orgId}`);
      await db.execute(sql`DELETE FROM grid_providers WHERE organization_id = ${orgId}`);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}`);
    }
  }
}

main().then(() => process.exit(0)).catch((error) => {
  console.error(error);
  process.exit(1);
});

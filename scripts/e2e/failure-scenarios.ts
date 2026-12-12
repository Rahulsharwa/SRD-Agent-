/**
 * Failure scenarios of docs/baserow-cloud/plan.md §12 that the other e2e
 * scripts do not already prove (Phase 13; the full matrix is
 * docs/baserow-cloud/scenarios.md). Local disposable database, fake Baserow;
 * any other network call throws.
 *
 *   bun run --conditions=react-server scripts/e2e/failure-scenarios.ts
 *
 *   #8  password changed: the sync fails clearly, loses nothing, resumes after rotation
 *   #16 self-hosted Baserow: a second connection; the workspace moved to it is filled from PostgreSQL
 *   #18 PostgreSQL down: workers claim and send nothing (child process, dead port)
 *   #21 an older webhook after a newer one is not applied
 *   #22 a lead enrolled in a campaign cannot be deleted mid-outreach
 *   #24 encryption key lost: credentials unreadable, a clear state, nothing leaks
 *   #26 Baserow down for a long time: one queued row per record, then it converges
 *   #27 the customer edits AgentSDR ID: not applied, restored
 *   #30 disconnect during pending sync: sync off, queued pushes cancelled and counted
 *   and organization B sees none of it.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fakeBaserow, type Row } from "./fakeBaserow";
import { cleanupOrganizations } from "./cleanupOrganizations";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}
const CLOUD = "https://api.baserow.io";
const SELF_HOSTED = "https://baserow.selfhosted.example.test";
process.env.BETTER_AUTH_URL = "https://agentsdr.example.test";
process.env.BASEROW_ALLOWED_ORIGINS = SELF_HOSTED;
const EMAIL = "scenarios@example.com";
const login = { email: EMAIL, password: "Scenario-Pass-word-1!" };
const NEW_PASSWORD = "Scenario-Pass-word-2!";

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
const logged: string[] = [];
for (const level of ["log", "info", "warn", "error"] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    original(...args);
  };
}

async function main() {
  const { and, eq, sql } = await import("drizzle-orm");
  const { db } = await import("@/lib/db");
  const { organizations } = await import("@/lib/auth/schema");
  const { runInOrganization } = await import("@/lib/tenancy/scope");
  const { BLUEPRINTS, fieldSpec } = await import("@/lib/baserow/blueprints");
  const { people } = await import("@/lib/leads/schema");
  const { mailboxes, outreachCampaigns, outreachLeads } = await import("@/lib/outreach/schema");
  const { baserowSyncOutbox, baserowTables, baserowWorkspaces, baserowConnections } = await import("@/lib/baserow/schema");
  const conn = await import("@/lib/baserow/connections.server");
  const structure = await import("@/lib/baserow/structure.server");
  const engine = await import("@/lib/baserow/sync/engine.server");
  const inbox = await import("@/lib/baserow/sync/inbox.server");
  const admin = await import("@/lib/baserow/sync/admin.server");
  const { deleteLeadRecord } = await import("@/lib/leads/delete");

  const cloud = fakeBaserow(login);
  const selfHosted = fakeBaserow(login);
  const route = ((input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(CLOUD)) return cloud.fetch(input as never, init as never);
    if (url.startsWith(SELF_HOSTED)) return selfHosted.fetch(input as never, init as never);
    throw new Error(`Live network call attempted in a test: ${url.split("?")[0]}`);
  }) as typeof cloud.fetch;
  globalThis.fetch = route as unknown as typeof fetch;
  const opts = { fetch: route };

  type Fake = typeof cloud;
  function seed(fb: Fake) {
    const ws = { id: fb.id(), name: "AgentSDR Leads & CRM" };
    fb.workspaces.push(ws);
    const database = { id: fb.id(), name: "Leads CRM", workspaceId: ws.id };
    fb.databases.push(database);
    const ids = new Map<string, number>();
    for (const table of BLUEPRINTS.leads_crm.tables) {
      const t = { id: fb.id(), name: table.name, databaseId: database.id, rows: new Map<number, Row>() };
      fb.tables.push(t);
      ids.set(table.name, t.id);
      fb.fields.push({ id: fb.id(), tableId: t.id, name: table.fields[0].name, type: fieldSpec(table.fields[0]).type as string, primary: true });
    }
    for (const table of BLUEPRINTS.leads_crm.tables) {
      for (const field of table.fields.slice(1)) fb.addField(ids.get(table.name)!, fieldSpec(field, field.link ? ids.get(field.link.table) : undefined));
    }
    return { ws, database, leads: () => fb.tables.find((t) => t.id === ids.get("Leads"))! };
  }
  const C = seed(cloud);
  const S = seed(selfHosted);

  const tag = crypto.randomUUID().slice(0, 8);
  const [orgA] = await db.insert(organizations).values({ name: `Scenarios A ${tag}`, slug: `scenarios-a-${tag}` }).returning();
  const [orgB] = await db.insert(organizations).values({ name: `Scenarios B ${tag}`, slug: `scenarios-b-${tag}` }).returning();
  const A = <T>(fn: () => Promise<T>) => runInOrganization(orgA.id, fn);
  const B = <T>(fn: () => Promise<T>) => runInOrganization(orgB.id, fn);

  const tick = () => engine.runBaserowSyncTick(opts);
  const dueNow = () => db.update(baserowSyncOutbox).set({ nextAttemptAt: sql`now()` }).where(eq(baserowSyncOutbox.organizationId, orgA.id));
  const drain = async (rounds = 4) => { for (let i = 0; i < rounds; i++) { await tick(); await dueNow(); } };
  const outboxOf = (entityId: string) => db.select().from(baserowSyncOutbox).where(and(eq(baserowSyncOutbox.organizationId, orgA.id), eq(baserowSyncOutbox.entityId, entityId)));
  const outboxCount = async (orgId: string) => (await db.select({ n: sql<number>`count(*)::int` }).from(baserowSyncOutbox).where(eq(baserowSyncOutbox.organizationId, orgId)))[0].n;
  const rowOf = (fb: Fake, table: ReturnType<typeof C.leads>, entityId: string) => [...table.rows.values()].find((r) => r["AgentSDR ID"] === entityId);
  const personOf = async (id: string) => (await db.select().from(people).where(eq(people.id, id)))[0];
  const setTitle = (id: string, title: string) => A(() => db.update(people).set({ title, updatedAt: new Date() }).where(eq(people.id, id)));
  async function deliver(fb: Fake, table: ReturnType<typeof C.leads>, rows: Row[]) {
    const [reg] = await db.select().from(baserowTables).where(and(eq(baserowTables.organizationId, orgA.id), eq(baserowTables.baserowTableId, table.id)));
    const hook = [...fb.webhooks.values()].find((h) => h.tableId === table.id);
    assert.ok(hook, "a webhook is registered");
    const accepted = await inbox.acceptBaserowWebhook(orgA.id, reg.id, hook.headers[inbox.BASEROW_WEBHOOK_HEADER],
      { table_id: table.id, event_id: crypto.randomUUID(), event_type: "rows.updated", items: rows.map((r) => structuredClone(r)) });
    assert.equal(accepted.status, 200);
    return A(() => inbox.drainBaserowEvents(opts));
  }

  try {
    const data = await A(async () => {
      const make = (first: string) => db.insert(people).values({ organizationId: orgA.id, email: `${first.toLowerCase()}-${tag}@example.com`, firstName: first, lastName: "Case",
        fullName: `${first} Case`, title: "Founder", source: "e2e" }).returning().then((r) => r[0]);
      return { ana: await make("Ana"), bob: await make("Bob"), cy: await make("Cy"), dee: await make("Dee") };
    });
    await B(() => db.insert(people).values({ organizationId: orgB.id, email: `bea-${tag}@example.com`, firstName: "Bea", fullName: "Bea B", source: "e2e" }));
    const cloudConn = await A(() => conn.createBaserowConnection({ name: "Cloud", origin: CLOUD, authMethod: "password", ...login, makeDefault: true }, "e2e", opts));
    await A(() => conn.assignBaserowWorkspace({ purpose: "leads_crm", connectionId: cloudConn.id, baserowWorkspaceId: C.ws.id, databaseId: C.database.id }));
    assert.equal((await A(() => structure.checkWorkspaceStructure("leads_crm", opts))).result?.status, "ok");
    await A(() => admin.setBaserowSync("leads_crm", true, "e2e admin", opts));
    await drain();
    for (const p of Object.values(data)) assert.ok(rowOf(cloud, C.leads(), p.id), `${p.firstName} pushed`);

    console.log("#21 An older webhook after a newer one");
    await check("the newer edit stands; the late older event changes nothing", async () => {
      const row = rowOf(cloud, C.leads(), data.ana.id)!;
      const older = structuredClone(row);
      cloud.write(C.leads(), row, { "Job Title": "Newer Title" });
      older["Job Title"] = "Older Title";
      older["Updated At"] = new Date(Date.parse(String(row["Updated At"])) - 60_000).toISOString();
      await deliver(cloud, C.leads(), [row]);
      assert.equal((await personOf(data.ana.id)).title, "Newer Title");
      await deliver(cloud, C.leads(), [older]);
      assert.equal((await personOf(data.ana.id)).title, "Newer Title");
    });

    console.log("#27 The customer edits AgentSDR ID");
    await check("the edit is not applied to anyone, and the ID is put back", async () => {
      const count = async () => (await db.select({ n: sql<number>`count(*)::int` }).from(people).where(eq(people.organizationId, orgA.id)))[0].n;
      const before = await count();
      const row = rowOf(cloud, C.leads(), data.bob.id)!;
      cloud.write(C.leads(), row, { "AgentSDR ID": data.cy.id, "Job Title": "Hijacked" });
      await deliver(cloud, C.leads(), [row]);
      await setTitle(data.bob.id, "Bob Restored");
      await drain();
      assert.equal(await count(), before, "no record created or merged");
      assert.notEqual((await personOf(data.cy.id)).title, "Hijacked", "Cy's record is not overwritten through Bob's row");
      const rows = [...C.leads().rows.values()].filter((r) => r["AgentSDR ID"] === data.bob.id);
      assert.equal(rows.length, 1, "Bob has his row back by ID");
      assert.equal(rows[0]["Job Title"], "Bob Restored");
    });

    console.log("#26 Baserow down for a long time");
    await check("hundreds of edits queue one row per record, nothing is lost, and it converges once Baserow is back", async () => {
      cloud.state.fail = { status: 503, times: 1_000_000 };
      for (let i = 1; i <= 200; i++) await setTitle(data.cy.id, `Title ${i}`);
      await setTitle(data.dee.id, "Dee While Down");
      for (let i = 0; i < 6; i++) { await tick(); await dueNow(); }
      assert.equal((await outboxOf(data.cy.id)).length, 1, "one outbox row however many edits");
      assert.ok(await outboxCount(orgA.id) <= Object.keys(data).length + 2, "the outbox is bounded by records, not edits");
      const [row] = await outboxOf(data.cy.id);
      assert.notEqual(row.status, "synced");
      assert.notEqual(row.status, "dead_letter", "an outage does not burn through the attempts while the circuit is open");
      cloud.state.fail = null;
      // The cooldown has passed: the next request is the half-open probe, which closes the circuit when it works.
      await db.execute(sql`update baserow_quota_groups set cooldown_until = now() where organization_id = ${orgA.id}`);
      await drain(6);
      assert.equal(rowOf(cloud, C.leads(), data.cy.id)!["Job Title"], "Title 200");
      assert.equal(rowOf(cloud, C.leads(), data.dee.id)!["Job Title"], "Dee While Down");
      assert.equal((await outboxOf(data.cy.id))[0].status, "synced");
    });

    console.log("#8 The Baserow password changes");
    await check("the sync fails clearly and keeps the change; rotating the password resumes it", async () => {
      login.password = NEW_PASSWORD;
      cloud.revokeSessions();
      await setTitle(data.dee.id, "After Password Change");
      await drain(3);
      const [row] = await outboxOf(data.dee.id);
      assert.equal(row.status, "blocked", "a refused sign-in blocks the row; it does not dead-letter it");
      assert.equal(row.errorCode, "auth_failed");
      assert.notEqual(rowOf(cloud, C.leads(), data.dee.id)!["Job Title"], "After Password Change");
      const health = await A(() => conn.checkBaserowConnection(cloudConn.id, opts));
      assert.equal(health.ok, false);
      assert.ok(!JSON.stringify(health).includes(NEW_PASSWORD) && !JSON.stringify(health).includes("Scenario-Pass-word-1!"));
      await A(() => conn.updateBaserowConnection(cloudConn.id, { credentials: { origin: CLOUD, authMethod: "password", email: EMAIL, password: NEW_PASSWORD } }, "e2e", opts));
      await drain(4);
      assert.equal(rowOf(cloud, C.leads(), data.dee.id)!["Job Title"], "After Password Change");
    });

    console.log("#24 The encryption key is lost");
    await check("stored credentials read as unreadable, the connection says so, and nothing crashes or leaks", async () => {
      const key = process.env.INTEGRATION_CREDENTIALS_KEY;
      process.env.INTEGRATION_CREDENTIALS_KEY = "a-different-key-than-the-one-that-encrypted-them";
      try {
        const health = await A(() => conn.checkBaserowConnection(cloudConn.id, opts));
        assert.equal(health.ok, false);
        assert.match(health.message, /could not be read|Enter them again/i);
        await setTitle(data.ana.id, "Unreadable Key");
        await drain(2);
        assert.notEqual(rowOf(cloud, C.leads(), data.ana.id)!["Job Title"], "Unreadable Key", "nothing is sent with unreadable credentials");
      } finally {
        process.env.INTEGRATION_CREDENTIALS_KEY = key;
      }
      await A(() => conn.checkBaserowConnection(cloudConn.id, opts));
      await drain(4);
      assert.equal(rowOf(cloud, C.leads(), data.ana.id)!["Job Title"], "Unreadable Key", "with the key back, it resumes");
    });

    console.log("#22 A lead deleted mid-outreach");
    await check("a person enrolled in a campaign cannot be deleted; the enrollment stays", async () => {
      const lead = await A(async () => {
        const [box] = await db.insert(mailboxes).values({ organizationId: orgA.id, emailAddress: `box-${tag}@send.test`, status: "connected", dailySendLimit: 5 }).returning();
        const [cmp] = await db.insert(outreachCampaigns).values({ organizationId: orgA.id, name: `Mid ${tag}`, status: "active", sequence: [{ stepNumber: 1, subject: "Hi", body: "Hi", waitDays: 0 }] }).returning();
        return (await db.insert(outreachLeads).values({ personId: data.bob.id, campaignId: cmp.id, mailboxId: box.id, sequenceStatus: "initial_sent", currentStep: 1 }).returning())[0];
      });
      assert.equal(await A(() => deleteLeadRecord("people", data.bob.id)), "linked");
      assert.ok(await personOf(data.bob.id));
      assert.equal((await db.select().from(outreachLeads).where(eq(outreachLeads.id, lead.id))).length, 1);
    });

    console.log("#16 Moving to a self-hosted Baserow");
    await check("a second connection on a self-hosted origin; the workspace moved to it is filled from PostgreSQL and webhooks re-registered there", async () => {
      const selfConn = await A(() => conn.createBaserowConnection({ name: "Self-hosted", origin: SELF_HOSTED, authMethod: "password", ...login }, "e2e", opts));
      await assert.rejects(A(() => conn.assignBaserowWorkspace({ purpose: "leads_crm", connectionId: selfConn.id, baserowWorkspaceId: S.ws.id, databaseId: S.database.id })),
        /Switch sync off/, "a workspace is not moved while it syncs");
      await A(() => admin.setBaserowSync("leads_crm", false, "e2e admin", opts));
      await A(() => conn.assignBaserowWorkspace({ purpose: "leads_crm", connectionId: selfConn.id, baserowWorkspaceId: S.ws.id, databaseId: S.database.id }));
      assert.equal((await A(() => structure.checkWorkspaceStructure("leads_crm", opts))).result?.status, "ok");
      await A(() => admin.setBaserowSync("leads_crm", true, "e2e admin", opts));
      await drain(6);
      for (const p of Object.values(data)) {
        const row = rowOf(selfHosted, S.leads(), p.id);
        assert.ok(row, `${p.firstName} is in the self-hosted workspace`);
        assert.equal(row!.Email, (await personOf(p.id)).email);
      }
      assert.ok([...selfHosted.webhooks.values()].some((h) => h.tableId === S.leads().id), "webhook registered on the new instance");
      assert.equal([...cloud.webhooks.values()].filter((h) => h.tableId === C.leads().id).length, 0, "the old instance's webhook removed");
    });

    console.log("#30 Disconnect during a pending sync");
    await check("sync goes off, queued pushes are cancelled and counted, and a late tick writes nothing", async () => {
      const [ws] = await db.select().from(baserowWorkspaces).where(and(eq(baserowWorkspaces.organizationId, orgA.id), eq(baserowWorkspaces.purpose, "leads_crm")));
      await setTitle(data.ana.id, "Pending At Disconnect");
      await setTitle(data.cy.id, "Also Pending");
      const rowWrites = () => selfHosted.calls.filter((c) => c.method !== "GET" && c.path.startsWith("/api/database/rows/")).length;
      const result = await A(() => conn.disconnectBaserowConnection(ws.connectionId!, "e2e", opts));
      assert.equal(result.status, "disconnected");
      assert.equal(result.cancelledSync, 2);
      const [after] = await db.select().from(baserowWorkspaces).where(eq(baserowWorkspaces.id, ws.id));
      assert.equal(after.syncEnabled, false);
      assert.equal([...selfHosted.webhooks.values()].length, 0, "our webhooks removed before the credentials went");
      await setTitle(data.ana.id, "After Disconnect");
      const writesBefore = rowWrites();
      await drain(2);
      assert.equal(rowWrites(), writesBefore, "no row written after the disconnect");
      assert.equal(rowOf(selfHosted, S.leads(), data.ana.id)!["Job Title"] === "After Disconnect", false);
      assert.equal((await outboxOf(data.ana.id)).filter((r) => r.status !== "synced").length, 0, "nothing queued for a switched-off workspace");
      const [stored] = await db.select().from(baserowConnections).where(eq(baserowConnections.id, ws.connectionId!));
      assert.ok(stored.disconnectedAt);
    });

    console.log("Organization B");
    await check("B queued, synced and holds nothing of A's", async () => {
      assert.equal(await outboxCount(orgB.id), 0);
      const tables = await B(() => db.select().from(baserowTables).where(eq(baserowTables.organizationId, orgB.id)));
      assert.equal(tables.length, 0);
      for (const fb of [cloud, selfHosted]) for (const t of fb.tables) for (const row of t.rows.values()) assert.ok(!String(row.Email ?? "").startsWith("bea-"));
    });

    console.log("#18 PostgreSQL unreachable");
    await check("the sync, email and deletion workers fail fast and send nothing", async () => {
      const child = spawnSync(process.execPath, ["run", "--conditions=react-server", "scripts/e2e/postgres-down-probe.ts"], {
        env: { ...process.env, DATABASE_URL: "postgres://nobody:nothing@127.0.0.1:1/none", DATABASE_SSL: "disable" }, encoding: "utf8", timeout: 120_000,
      });
      const out = `${child.stdout}${child.stderr}`;
      assert.equal(child.status, 0, out);
      assert.match(out, /network calls: 0/);
      assert.match(out, /sends: 0/);
      assert.match(out, /emailit: refused/);
      assert.match(out, /sync: refused/);
      assert.match(out, /email: refused/);
      assert.match(out, /deletion: refused/);
    });

    await check("no password appears in any log line", async () => {
      for (const line of logged) for (const secret of ["Scenario-Pass-word-1!", NEW_PASSWORD]) assert.ok(!line.includes(secret), "a password reached the log");
    });
  } finally {
    await cleanupOrganizations([orgA.id, orgB.id]);
  }
  console.log(`\n${passed} checks passed. Fake Baserow only: nothing left this machine.`);
}

main().then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});

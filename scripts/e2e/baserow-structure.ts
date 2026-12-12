/**
 * Baserow blueprints, structure check and Fix automatically (Phase 2,
 * docs/baserow-cloud/plan.md §10) end to end, on a local disposable database,
 * with a stateful fake Baserow: global fetch throws for the whole run, so
 * nothing reaches a live service.
 *
 *   bun run --conditions=react-server scripts/e2e/baserow-structure.ts
 *
 * Needs the Phase 1 and Phase 2 tables (scripts/create-baserow-connection-tables.ts,
 * scripts/create-baserow-registry-tables.ts). Creates two organizations,
 * removes everything it made, refuses a non-local DATABASE_URL.
 */
import assert from "node:assert/strict";
import type { BaserowFieldDetail } from "@/lib/baserow/client";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}

globalThis.fetch = (async (input: unknown) => {
  throw new Error(`Live network call attempted in a test: ${String(input).split("?")[0]}`);
}) as unknown as typeof fetch;

const CLOUD = "https://api.baserow.io";
const SECRETS = {
  opsPassword: "Ops-Pass-word-123!",
  provisioningPassword: "Prov-Pass-word-456!",
  socialPassword: "Social-Pass-word-789!",
  campaignsToken: "cmpTok000000000000000000000000009",
  orgBToken: "orgBTk000000000000000000000000009",
};

type FakeTable = { id: number; name: string; databaseId: number; rows: number };
type FakeField = BaserowFieldDetail & { tableId: number };

/**
 * A fake Baserow with real structure: workspaces, databases, tables, fields.
 * Tokens read rows and fields only; structure needs a JWT, as in Baserow.
 * A link created with has_related_field adds the reverse link, as Baserow does.
 */
function fakeBaserow() {
  let nextId = 1000;
  const id = () => ++nextId;
  const tokens = new Set<string>();
  const logins = new Map<string, string>();
  const workspaces: { id: number; name: string }[] = [];
  const databases: { id: number; name: string; workspaceId: number }[] = [];
  const tables: FakeTable[] = [];
  const fields: FakeField[] = [];
  const calls: { method: string; path: string; auth: string | null }[] = [];
  const state = { down: false };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fieldOut = (f: FakeField): BaserowFieldDetail => {
    const out: Partial<FakeField> = { ...f };
    delete out.tableId;
    return out as BaserowFieldDetail;
  };
  const dbOut = (d: (typeof databases)[number]) => ({
    id: d.id, name: d.name, type: "database", workspace: workspaces.find((w) => w.id === d.workspaceId),
    tables: tables.filter((t) => t.databaseId === d.id).map(({ id, name }) => ({ id, name })),
  });

  function addField(tableId: number, spec: Record<string, unknown>): FakeField {
    const { has_related_field: related, select_options: options, ...rest } = spec as { has_related_field?: boolean; select_options?: { value: string; color: string }[] } & Record<string, unknown>;
    const field = {
      id: id(), tableId, primary: false, ...rest,
      ...(options ? { select_options: options.map((o) => ({ id: id(), value: o.value, color: o.color })) } : {}),
    } as FakeField;
    fields.push(field);
    if (field.type === "link_row" && related && field.link_row_table_id) {
      const self = tables.find((t) => t.id === tableId)!;
      fields.push({ id: id(), tableId: field.link_row_table_id, name: self.name, type: "link_row", primary: false, link_row_table_id: tableId, link_row_multiple_relationships: true });
    }
    return field;
  }

  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    const auth = new Headers(init?.headers).get("authorization");
    const url = new URL(input);
    const path = url.pathname;
    calls.push({ method, path, auth });
    if (state.down) throw new Error("ECONNREFUSED");
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (path === "/api/user/token-auth/") {
      return logins.get(String(body.email)) === body.password ? json({ access_token: `jwt-${String(body.email)}` }) : json({ error: "ERROR_INVALID_CREDENTIALS" }, 400);
    }
    const tokenOk = auth?.startsWith("Token ") && tokens.has(auth.slice(6));
    const jwtOk = auth?.startsWith("JWT jwt-") && logins.has(auth.slice(8));
    if (!tokenOk && !jwtOk) return json({ error: "ERROR_INVALID_TOKEN" }, 401);
    let m: RegExpExecArray | null;
    if (method === "GET" && path === "/api/database/tokens/check/") return json({ token: "OK" });
    if (method === "GET" && path === "/api/database/tables/all-tables/") return json(tables.map((t) => ({ id: t.id, name: t.name, database_id: t.databaseId })));
    if (method === "GET" && (m = /^\/api\/database\/fields\/table\/(\d+)\/$/.exec(path))) return json(fields.filter((f) => f.tableId === Number(m![1])).map(fieldOut));
    if (method === "GET" && (m = /^\/api\/database\/rows\/table\/(\d+)\/$/.exec(path))) {
      return json({ count: tables.find((t) => t.id === Number(m![1]))?.rows ?? 0, next: null, results: [] });
    }
    if (!jwtOk) return json({ error: "ERROR_PERMISSION_DENIED" }, 403); // everything below is structure
    if (method === "GET" && path === "/api/workspaces/") return json(workspaces);
    if (method === "GET" && path === "/api/applications/") return json(databases.map(dbOut));
    if (method === "GET" && (m = /^\/api\/applications\/workspace\/(\d+)\/$/.exec(path))) return json(databases.filter((d) => d.workspaceId === Number(m![1])).map(dbOut));
    if (method === "POST" && (m = /^\/api\/applications\/workspace\/(\d+)\/$/.exec(path))) {
      const database = { id: id(), name: String(body.name), workspaceId: Number(m[1]) };
      databases.push(database);
      return json({ id: database.id, name: database.name });
    }
    if (method === "POST" && (m = /^\/api\/database\/tables\/database\/(\d+)\/$/.exec(path))) {
      const table = { id: id(), name: String(body.name), databaseId: Number(m[1]), rows: 0 };
      tables.push(table);
      const header = (body.data as string[][] | undefined)?.[0]?.[0] ?? "Name";
      fields.push({ id: id(), tableId: table.id, name: header, type: "text", primary: true });
      return json({ id: table.id, name: table.name });
    }
    if (method === "POST" && (m = /^\/api\/database\/fields\/table\/(\d+)\/$/.exec(path))) return json(fieldOut(addField(Number(m[1]), body)));
    if (method === "PATCH" && (m = /^\/api\/database\/fields\/(\d+)\/$/.exec(path))) {
      const field = fields.find((f) => f.id === Number(m![1]));
      if (!field) return json({ error: "ERROR_FIELD_DOES_NOT_EXIST" }, 404);
      const { select_options: options, ...rest } = body as { select_options?: { id?: number; value: string; color: string }[] } & Record<string, unknown>;
      delete rest.has_related_field;
      Object.assign(field, rest);
      if (options) field.select_options = options.map((o) => ({ id: o.id ?? id(), value: o.value, color: o.color }));
      return json(fieldOut(field));
    }
    return json({ error: "not found" }, 404);
  };
  return { tokens, logins, workspaces, databases, tables, fields, calls, state, fetch, addField, id };
}

type Fake = ReturnType<typeof fakeBaserow>;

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

const logged: string[] = [];
for (const level of ["log", "info", "warn", "error"] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    original(...args);
  };
}

async function main() {
  const { sql } = await import("drizzle-orm");
  const { db } = await import("@/lib/db");
  const { organizations } = await import("@/lib/auth/schema");
  const { runInOrganization } = await import("@/lib/tenancy/scope");
  const { BLUEPRINTS, fieldSpec } = await import("@/lib/baserow/blueprints");
  const conn = await import("@/lib/baserow/connections.server");
  const structure = await import("@/lib/baserow/structure.server");
  const social = await import("@/lib/social/settings.server");

  const fb = fakeBaserow();
  fb.logins.set("ops@example.com", SECRETS.opsPassword);
  fb.logins.set("prov@example.com", SECRETS.provisioningPassword);
  fb.logins.set("social@example.com", SECRETS.socialPassword);
  fb.tokens.add(SECRETS.campaignsToken);
  fb.tokens.add(SECRETS.orgBToken);
  const opts = { fetch: fb.fetch };
  const outputs: unknown[] = [];
  const keep = <T>(value: T) => { outputs.push(value); return value; };
  const writes = () => fb.calls.filter((c) => c.method !== "GET" && c.path !== "/api/user/token-auth/");

  /** Builds a database from a blueprint the way Kuma might, then lets the test break it. */
  function seed(fake: Fake, workspaceName: string, databaseName: string | null, blueprint: (typeof BLUEPRINTS)[keyof typeof BLUEPRINTS]) {
    const ws = { id: fake.id(), name: workspaceName };
    fake.workspaces.push(ws);
    if (!databaseName) return { workspaceId: ws.id, databaseId: null, tableId: () => 0 };
    const database = { id: fake.id(), name: databaseName, workspaceId: ws.id };
    fake.databases.push(database);
    const ids = new Map<string, number>();
    for (const table of blueprint.tables) {
      const t = { id: fake.id(), name: table.name, databaseId: database.id, rows: 0 };
      fake.tables.push(t);
      ids.set(table.name, t.id);
      fake.fields.push({ id: fake.id(), tableId: t.id, name: table.fields[0].name, type: "text", primary: true });
    }
    for (const table of blueprint.tables) {
      for (const field of table.fields.slice(1)) fake.addField(ids.get(table.name)!, fieldSpec(field, field.link ? ids.get(field.link.table) : undefined));
    }
    return { workspaceId: ws.id, databaseId: database.id, tableId: (name: string) => ids.get(name)! };
  }
  const fieldIn = (fake: Fake, tableId: number, name: string) => fake.fields.find((f) => f.tableId === tableId && f.name === name);
  const drop = (fake: Fake, tableId: number, name: string) => fake.fields.splice(fake.fields.findIndex((f) => f.tableId === tableId && f.name === name), 1);

  const tag = crypto.randomUUID().slice(0, 8);
  const [orgA] = await db.insert(organizations).values({ name: `Baserow Structure E2E A ${tag}`, slug: `baserow-structure-a-${tag}` }).returning();
  const [orgB] = await db.insert(organizations).values({ name: `Baserow Structure E2E B ${tag}`, slug: `baserow-structure-b-${tag}` }).returning();
  const A = <T>(fn: () => Promise<T>) => runInOrganization(orgA.id, fn);
  const B = <T>(fn: () => Promise<T>) => runInOrganization(orgB.id, fn);
  const [orgC] = await db.insert(organizations).values({ name: `Baserow Structure E2E C ${tag}`, slug: `baserow-structure-c-${tag}` }).returning();
  const C = <T>(fn: () => Promise<T>) => runInOrganization(orgC.id, fn);

  try {
    // Kuma built Access without the timestamps and Team Access without Email; a customer added a field of their own.
    const access = seed(fb, "AgentSDR Access", "Access", BLUEPRINTS.access);
    for (const t of BLUEPRINTS.access.tables) for (const n of ["Created At", "Updated At"]) if (fieldIn(fb, access.tableId(t.name), n)) drop(fb, access.tableId(t.name), n);
    drop(fb, access.tableId("Team Access"), "Email");
    fb.addField(access.tableId("Connections"), { name: "My notes", type: "long_text" });
    // Leads & CRM: timestamps and emails as plain text, Tags missing, and Leads already holds rows.
    const leads = seed(fb, "AgentSDR Leads & CRM", "Leads CRM", BLUEPRINTS.leads_crm);
    for (const t of BLUEPRINTS.leads_crm.tables) for (const n of ["Created At", "Updated At"]) Object.assign(fieldIn(fb, leads.tableId(t.name), n)!, { type: "text" });
    Object.assign(fieldIn(fb, leads.tableId("Leads"), "Email")!, { type: "text" });
    Object.assign(fieldIn(fb, leads.tableId("Suppressions"), "Email")!, { type: "text" });
    drop(fb, leads.tableId("Leads"), "Tags");
    fb.tables.find((t) => t.id === leads.tableId("Leads"))!.rows = 3;
    // Campaigns & Analytics: the workspace exists, nothing in it.
    seed(fb, "AgentSDR Campaigns & Analytics", null, BLUEPRINTS.campaigns);

    const ops = keep(await A(() => conn.createBaserowConnection({
      name: "Ops Cloud", origin: CLOUD, authMethod: "password", email: "ops@example.com", password: SECRETS.opsPassword, makeDefault: true,
    }, "e2e", opts)));
    const campaignsToken = keep(await A(() => conn.createBaserowConnection({ name: "Campaigns token", origin: CLOUD, authMethod: "token", token: SECRETS.campaignsToken }, "e2e", opts)));

    console.log("Blueprints and discovery");
    await check("an unknown workspace purpose is a 404; an unassigned one asks for a connection", async () => {
      await rejects(A(() => structure.checkWorkspaceStructure("nope", opts)), /Unknown workspace/, 404);
      await rejects(A(() => structure.checkWorkspaceStructure("access", opts)), /Assign a connection/, 409);
    });
    await check("every purpose is listed with its blueprint and Kuma prompt before any check", async () => {
      const { views } = keep(await A(() => structure.workspaceViews()));
      assert.deepEqual(views.map((v) => v.purpose), ["access", "leads_crm", "campaigns", "social"]);
      for (const v of views) {
        assert.equal(v.result, null);
        assert.ok(v.prompts.length >= 1 && v.prompts[0].text.length > 200);
      }
      assert.match(views[0].prompts[0].text, /Table "Team Access":\n\(one row per person and workspace\)\n- Access: single line text/);
    });
    await check("discovery lists workspaces and databases (signed in) and database ids (token); read-only", async () => {
      const before = writes().length;
      const signedIn = keep(await A(() => structure.discoverBaserowWorkspaces(ops.id, opts)));
      assert.equal(signedIn.byToken, false);
      assert.deepEqual(signedIn.workspaces.map((w) => w.name), ["AgentSDR Access", "AgentSDR Leads & CRM", "AgentSDR Campaigns & Analytics"]);
      assert.equal(signedIn.workspaces[0].databases[0].name, "Access");
      const byToken = keep(await A(() => structure.discoverBaserowWorkspaces(campaignsToken.id, opts)));
      assert.equal(byToken.byToken, true);
      assert.ok(byToken.workspaces[0].databases.some((d) => d.id === leads.databaseId));
      assert.equal(writes().length, before);
    });

    console.log("Structure check");
    await check("finds the workspace and database by name, stores the registry, changes nothing in Baserow", async () => {
      await A(() => conn.assignBaserowWorkspace({ purpose: "access", connectionId: ops.id }));
      const before = writes().length;
      const view = keep(await A(() => structure.checkWorkspaceStructure("access", opts)));
      assert.equal(writes().length, before, "a check never writes to Baserow");
      assert.equal(view.result?.status, "missing_fields");
      assert.equal(view.result?.counts.missing, 10);
      assert.equal(view.workspace?.baserowWorkspaceId, access.workspaceId);
      assert.equal(view.workspace?.databaseId, access.databaseId);
      const connections = view.result!.tables.find((t) => t.key === "connections")!;
      assert.deepEqual(connections.extras.map((e) => [e.name, e.related]), [["My notes", false]]);
      const rows = await db.execute(sql`SELECT count(*)::int AS n FROM baserow_tables WHERE organization_id = ${orgA.id} AND baserow_table_id IS NOT NULL`);
      assert.equal((rows as unknown as { n: number }[])[0].n, 5);
      const fieldRows = await db.execute(sql`SELECT count(*)::int AS n FROM baserow_fields WHERE organization_id = ${orgA.id}`);
      assert.equal((fieldRows as unknown as { n: number }[])[0].n, BLUEPRINTS.access.tables.reduce((s, t) => s + t.fields.length, 0));
      assert.equal(view.plan?.actions.length, 10);
      assert.ok(view.plan!.actions.every((a) => a.kind === "create_field"));
    });
    await check("the stored result reads back without calling Baserow", async () => {
      const before = fb.calls.length;
      const { views } = keep(await A(() => structure.workspaceViews()));
      assert.equal(fb.calls.length, before);
      assert.equal(views[0].result?.status, "missing_fields");
      assert.equal(views[0].plan?.actions.length, 10);
    });

    console.log("Fix automatically");
    await check("adds exactly what is missing, keeps the customer's field, never deletes; verified by a second check", async () => {
      const notes = { ...fieldIn(fb, access.tableId("Connections"), "My notes")! };
      const view = keep(await A(() => structure.fixWorkspaceStructure("access", "e2e admin", opts)));
      assert.equal(view.result?.status, "ok");
      assert.equal(view.lastFix?.status, "applied");
      assert.ok(view.lastFix?.verifiedAt);
      assert.equal(view.lastFix?.steps.length, 10);
      assert.ok(view.lastFix!.steps.every((s) => s.ok));
      assert.equal(view.lastFix?.startedBy, "e2e admin");
      assert.deepEqual(fieldIn(fb, access.tableId("Connections"), "My notes"), notes);
      assert.equal(fieldIn(fb, access.tableId("Audit Log"), "Created At")?.type, "created_on");
      assert.equal(fieldIn(fb, access.tableId("Audit Log"), "Updated At"), undefined, "append-only: no Updated At");
      assert.equal(fieldIn(fb, access.tableId("Team Access"), "Email")?.type, "email");
      assert.ok(!fb.calls.some((c) => c.method === "DELETE"));
    });
    await check("a renamed field keeps working by its id", async () => {
      Object.assign(fieldIn(fb, access.tableId("Connections"), "Key Hint")!, { name: "Masked key" });
      const view = keep(await A(() => structure.checkWorkspaceStructure("access", opts)));
      const field = view.result!.tables.find((t) => t.key === "connections")!.fields.find((f) => f.key === "key_hint")!;
      assert.equal(field.status, "ok");
      assert.equal(field.actualName, "Masked key");
      assert.equal(view.result?.status, "ok");
    });
    await check("a table holding rows keeps its data: only lossless changes run, the rest is reported", async () => {
      await A(() => conn.assignBaserowWorkspace({ purpose: "leads_crm", connectionId: ops.id }));
      const before = keep(await A(() => structure.checkWorkspaceStructure("leads_crm", opts)));
      assert.equal(before.result?.status, "missing_fields");
      const leadsEmail = () => before.result!.tables.find((t) => t.key === "leads")!.fields.find((f) => f.key === "email")!;
      assert.equal(leadsEmail().status, "compatible");
      const view = keep(await A(() => structure.fixWorkspaceStructure("leads_crm", "e2e admin", opts)));
      assert.equal(fieldIn(fb, leads.tableId("Leads"), "Email")?.type, "text", "a field holding data is not converted");
      assert.equal(fieldIn(fb, leads.tableId("Suppressions"), "Email")?.type, "email", "an empty table's field is");
      assert.equal(fieldIn(fb, leads.tableId("Leads"), "Created At")?.type, "created_on", "timestamps are computed by Baserow");
      assert.equal(fieldIn(fb, leads.tableId("Leads"), "Tags")?.type, "multiple_select");
      assert.ok(view.lastFix?.skipped.some((s) => s.name === "Email" && /has rows/.test(s.reason)));
      assert.equal(view.result?.status, "ok", "what remains is compatible: sync works");
      assert.equal(view.lastFix?.status, "applied");
    });
    await check("a token connection cannot fix; a provisioning sign-in on the same Baserow can", async () => {
      await A(() => conn.assignBaserowWorkspace({ purpose: "campaigns", connectionId: campaignsToken.id }));
      let { views } = await A(() => structure.workspaceViews());
      assert.match(views[2].fixBlocked ?? "", /email and password/);
      await rejects(A(() => structure.fixWorkspaceStructure("campaigns", "e2e", opts)), /email and password/, 409);
      await rejects(A(() => structure.checkWorkspaceStructure("campaigns", opts)), /database id/, 409);
      keep(await A(() => conn.createBaserowConnection({
        name: "Provisioning", purpose: "provisioning", origin: CLOUD, authMethod: "password", email: "prov@example.com", password: SECRETS.provisioningPassword,
      }, "e2e", opts)));
      ({ views } = await A(() => structure.workspaceViews()));
      assert.equal(views[2].fixBlocked, null);
    });
    await check("a missing database is created with every table, field and link, in order", async () => {
      const view = keep(await A(() => structure.fixWorkspaceStructure("campaigns", "e2e admin", opts)));
      assert.equal(view.lastFix?.status, "applied");
      assert.equal(view.result?.status, "ok");
      const database = fb.databases.find((d) => d.name === "Campaigns")!;
      assert.equal(view.workspace?.databaseId, database.id);
      const made = fb.tables.filter((t) => t.databaseId === database.id);
      assert.deepEqual(made.map((t) => t.name), BLUEPRINTS.campaigns.tables.map((t) => t.name));
      const comment = fb.fields.find((f) => f.tableId === made.find((t) => t.name === "Comments")!.id && f.primary)!;
      assert.equal(comment.type, "long_text", "a primary field that is not text is converted after the table is made");
      const emails = made.find((t) => t.name === "Emails")!;
      const enrollment = fb.fields.find((f) => f.tableId === emails.id && f.name === "Enrollment")!;
      assert.equal(enrollment.link_row_table_id, made.find((t) => t.name === "Enrollments")!.id);
      const campaigns = view.result!.tables.find((t) => t.key === "campaigns")!;
      assert.ok(campaigns.extras.length >= 7 && campaigns.extras.every((e) => e.related), "Baserow's reverse links are recognised");
      // The token connection can now check it, by the stored database id.
      const checked = keep(await A(() => structure.checkWorkspaceStructure("campaigns", opts)));
      assert.equal(checked.result?.status, "ok");
    });
    await check("one run at a time; a run left by a crashed process is closed and replaced", async () => {
      const [ws] = (await db.execute(sql`SELECT id FROM baserow_workspaces WHERE organization_id = ${orgA.id} AND purpose = 'access'`)) as unknown as { id: string }[];
      await db.execute(sql`INSERT INTO baserow_schema_migrations (organization_id, workspace_id, blueprint_key, to_version, status) VALUES (${orgA.id}, ${ws.id}, 'access', '1', 'running')`);
      await rejects(A(() => structure.fixWorkspaceStructure("access", "e2e", opts)), /already running/, 409);
      await db.execute(sql`UPDATE baserow_schema_migrations SET created_at = now() - interval '20 minutes' WHERE organization_id = ${orgA.id} AND status = 'running'`);
      const view = await A(() => structure.fixWorkspaceStructure("access", "e2e", opts));
      assert.equal(view.lastFix?.status, "applied");
      const runs = await A(() => structure.fixHistory("access"));
      assert.ok(runs.some((r) => r.status === "failed" && /restarted/.test(r.error ?? "")));
      await assert.rejects(db.execute(sql`INSERT INTO baserow_schema_migrations (organization_id, workspace_id, blueprint_key, to_version, status) VALUES
        (${orgA.id}, ${ws.id}, 'access', '1', 'running'), (${orgA.id}, ${ws.id}, 'access', '1', 'running')`), "the database allows one running fix per workspace");
    });
    await check("Baserow unavailable: the check fails clearly, the fix is recorded as failed, the page still loads", async () => {
      fb.state.down = true;
      try {
        await rejects(A(() => structure.checkWorkspaceStructure("access", opts)), /did not respond/);
        await rejects(A(() => structure.fixWorkspaceStructure("access", "e2e", opts)), /did not respond/);
        const runs = await A(() => structure.fixHistory("access"));
        assert.equal(runs[0].status, "failed");
        assert.match(runs[0].error ?? "", /did not respond/);
        const { views } = await A(() => structure.workspaceViews());
        assert.equal(views[0].result?.status, "ok", "the last stored check is kept");
      } finally {
        fb.state.down = false;
      }
    });
    await check("Social Media is checked by its own mapping and never fixed here", async () => {
      await rejects(A(() => structure.fixWorkspaceStructure("social", "e2e", opts)), /n8n/, 409);
      const { views } = await A(() => structure.workspaceViews());
      assert.equal(views[3].plan, null);
      assert.match(views[3].fixBlocked ?? "", /Settings → Social Media/);
    });

    console.log("Connect every workspace with Social Media's sign-in");
    await check("needs Social Media's Baserow first", async () => {
      await rejects(C(() => structure.connectAllWorkspaces("e2e", opts)), /Social Media first/, 409);
    });
    await check("copies the sign-in into a default Baserow Cloud connection, assigns and checks all three, writes nothing", async () => {
      await C(() => social.saveBaserowConnection({ origin: CLOUD, authMethod: "password", email: "social@example.com", password: SECRETS.socialPassword }, fb.fetch));
      const before = writes().length;
      const result = keep(await C(() => structure.connectAllWorkspaces("e2e", opts)));
      assert.equal(writes().length, before, "nothing written to Baserow");
      assert.equal(result.connection.name, "Baserow Cloud");
      assert.equal(result.connection.origin, CLOUD);
      const { connections } = await C(() => conn.listBaserowConnections());
      const copy = connections.find((c) => c.id === result.connection.id)!;
      assert.equal(copy.storage, "native");
      assert.equal(copy.isDefault, true);
      assert.equal(copy.accountEmail, "social@example.com");
      assert.equal(connections.find((c) => c.storage === "social")?.purpose, "social", "Social keeps its own connection");
      const byPurpose = Object.fromEntries(result.workspaces.map((w) => [w.purpose, w]));
      for (const purpose of ["access", "leads_crm", "campaigns"]) assert.equal(byPurpose[purpose].assigned, true, purpose);
      assert.equal(byPurpose.access.error, null);
      assert.notEqual(byPurpose.access.status, "missing", "found AgentSDR Access by name");
      assert.equal(byPurpose.leads_crm.rows, 3, "row counts are read");
      assert.equal(byPurpose.campaigns.error, null);
      const views = result.views.filter((v) => v.purpose !== "social");
      assert.ok(views.every((v) => v.connection?.id === copy.id && v.workspace?.checkedAt));
    });
    await check("running it again reuses the same connection and keeps assignments", async () => {
      const again = await C(() => structure.connectAllWorkspaces("e2e", opts));
      const { connections } = await C(() => conn.listBaserowConnections());
      assert.equal(connections.filter((c) => c.storage === "native" && c.status !== "disconnected").length, 1);
      assert.ok(again.workspaces.every((w) => !w.assigned));
    });

    console.log("Isolation");
    await check("organization B sees, checks and fixes nothing of A's", async () => {
      const bConn = keep(await B(() => conn.createBaserowConnection({ name: "B token", origin: CLOUD, authMethod: "token", token: SECRETS.orgBToken }, "e2e", opts)));
      const { views } = keep(await B(() => structure.workspaceViews()));
      assert.ok(views.every((v) => v.workspace === null && v.result === null && v.lastFix === null));
      await rejects(B(() => structure.checkWorkspaceStructure("access", opts)), /Assign a connection/, 409);
      await rejects(B(() => structure.fixWorkspaceStructure("access", "e2e", opts)), /Assign a connection/, 409);
      assert.deepEqual(await B(() => structure.fixHistory("access")), []);
      await rejects(B(() => structure.discoverBaserowWorkspaces(ops.id, opts)), /not found/i, 404);
      await rejects(B(() => conn.assignBaserowWorkspace({ purpose: "access", connectionId: ops.id })), /not found/i, 404);
      // The database refuses a registry row pointing at another organization's workspace.
      const [wsA] = (await db.execute(sql`SELECT id FROM baserow_workspaces WHERE organization_id = ${orgA.id} AND purpose = 'access'`)) as unknown as { id: string }[];
      await assert.rejects(db.execute(sql`INSERT INTO baserow_tables (organization_id, workspace_id, key, name, direction, customer_creates) VALUES (${orgB.id}, ${wsA.id}, 'x', 'x', 'push', 'no')`));
      await assert.rejects(db.execute(sql`INSERT INTO baserow_schema_migrations (organization_id, workspace_id, blueprint_key, to_version) VALUES (${orgB.id}, ${wsA.id}, 'access', '1')`));
      assert.ok(bConn.id);
    });

    console.log("Secrets");
    await check("no secret in any response, error, log line or registry row", async () => {
      const text = JSON.stringify(outputs) + JSON.stringify(await A(() => structure.workspaceViews())) + logged.join("\n");
      for (const [name, secret] of Object.entries(SECRETS)) assert.ok(!text.includes(secret), `${name} leaked`);
      const stored = JSON.stringify(await db.execute(sql`SELECT t.*, f.* FROM baserow_tables t LEFT JOIN baserow_fields f ON f.table_id = t.id WHERE t.organization_id IN (${orgA.id}, ${orgB.id}, ${orgC.id})`))
        + JSON.stringify(await db.execute(sql`SELECT * FROM baserow_schema_migrations WHERE organization_id IN (${orgA.id}, ${orgB.id}, ${orgC.id})`));
      for (const [name, secret] of Object.entries(SECRETS)) assert.ok(!stored.includes(secret), `${name} stored`);
    });

    console.log(`\n${passed} checks passed`);
  } finally {
    for (const orgId of [orgA.id, orgB.id, orgC.id]) {
      await db.execute(sql`DELETE FROM baserow_fields WHERE organization_id = ${orgId}`);
      await db.execute(sql`DELETE FROM baserow_tables WHERE organization_id = ${orgId}`);
      await db.execute(sql`DELETE FROM baserow_schema_migrations WHERE organization_id = ${orgId}`);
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

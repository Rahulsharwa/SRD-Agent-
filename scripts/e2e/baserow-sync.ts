/**
 * The Baserow sync (Phase 7, docs/baserow-cloud/plan.md §3.2, §4, §5) end to
 * end on a local disposable database, against a stateful fake Baserow (rows,
 * fields, webhooks): global fetch throws for the whole run, so nothing
 * reaches a live service, and no email or post is ever sent.
 *
 *   bun run --conditions=react-server scripts/e2e/baserow-sync.ts
 *
 * Needs the Phase 1–7 tables (scripts/create-baserow-*.ts,
 * create-identity-suppression-tables.ts, create-baserow-sync-tables.ts).
 * Creates two organizations, removes everything it made, refuses a
 * non-local DATABASE_URL.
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
// Webhooks are registered only for a public https address.
process.env.BETTER_AUTH_URL = "https://agentsdr.example.test";

const CLOUD = "https://api.baserow.io";
const PASSWORD = "Sync-Pass-word-321!";
const EMAIL = "sync@example.com";

type Row = { id: number } & Record<string, unknown>;
type FakeField = BaserowFieldDetail & { tableId: number };
type FakeTable = { id: number; name: string; databaseId: number; rows: Map<number, Row> };

/** A fake Baserow with structure, rows (user field names) and webhooks. */
function fakeBaserow() {
  let nextId = 5000;
  const id = () => ++nextId;
  const workspaces: { id: number; name: string }[] = [];
  const databases: { id: number; name: string; workspaceId: number }[] = [];
  const tables: FakeTable[] = [];
  const fields: FakeField[] = [];
  const webhooks = new Map<number, { tableId: number; url: string; headers: Record<string, string>; events: string[] }>();
  const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
  /** `lose`: drop the answer to the next row write, before or after it lands. `onWrite`: runs before a row write. */
  const state: { lose: "before" | "after" | null; onWrite: (() => Promise<void>) | null } = { lose: null, onWrite: null };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fieldOut = (f: FakeField): BaserowFieldDetail => { const out: Partial<FakeField> = { ...f }; delete out.tableId; return out as BaserowFieldDetail; };
  const dbOut = (d: (typeof databases)[number]) => ({
    id: d.id, name: d.name, type: "database", workspace: workspaces.find((w) => w.id === d.workspaceId),
    tables: tables.filter((t) => t.databaseId === d.id).map(({ id, name }) => ({ id, name })),
  });
  const tableFields = (tableId: number) => fields.filter((f) => f.tableId === tableId);

  function addField(tableId: number, spec: Record<string, unknown>) {
    const { has_related_field: related, select_options: options, ...rest } = spec as { has_related_field?: boolean; select_options?: { value: string; color: string }[] } & Record<string, unknown>;
    const field = { id: id(), tableId, primary: false, ...rest, ...(options ? { select_options: options.map((o) => ({ id: id(), value: o.value, color: o.color })) } : {}) } as FakeField;
    fields.push(field);
    if (field.type === "link_row" && related && field.link_row_table_id) {
      const self = tables.find((t) => t.id === tableId)!;
      fields.push({ id: id(), tableId: field.link_row_table_id, name: self.name, type: "link_row", primary: false, link_row_table_id: tableId, link_row_multiple_relationships: true });
    }
  }

  function primaryValue(tableId: number, rowId: number) {
    const primary = tableFields(tableId).find((f) => f.primary);
    return primary ? tables.find((t) => t.id === tableId)?.rows.get(rowId)?.[primary.name] ?? "" : "";
  }

  /** Request values (option ids, row ids) → stored values, as Baserow does. */
  function write(table: FakeTable, row: Row, values: Record<string, unknown>): Response | null {
    for (const [name, value] of Object.entries(values)) {
      const field = tableFields(table.id).find((f) => f.name === name);
      if (!field) return json({ error: "ERROR_NO_SUCH_FIELD", detail: name }, 400);
      if (field.type === "single_select") {
        const option = value === null ? null : field.select_options?.find((o) => o.id === value || o.value === value);
        if (value !== null && !option) return json({ error: "ERROR_REQUEST_BODY_VALIDATION" }, 400);
        row[name] = option ? { id: option.id, value: option.value, color: option.color } : null;
      } else if (field.type === "multiple_select") {
        row[name] = (value as number[]).map((v) => field.select_options!.find((o) => o.id === v)).filter(Boolean);
      } else if (field.type === "link_row") {
        row[name] = (value as number[]).map((v) => ({ id: v, value: String(primaryValue(field.link_row_table_id!, v)) }));
      } else if (field.type === "boolean") {
        row[name] = Boolean(value);
      } else if (field.type === "number") {
        row[name] = value === null || value === undefined ? null : String(value);
      } else {
        row[name] = value;
      }
    }
    row["Updated At"] = new Date().toISOString();
    return null;
  }

  function blankRow(table: FakeTable): Row {
    const row: Row = { id: id() };
    for (const f of tableFields(table.id)) row[f.name] = f.type === "link_row" || f.type === "multiple_select" ? [] : f.type === "boolean" ? false : null;
    row["Created At"] = row["Updated At"] = new Date().toISOString();
    return row;
  }

  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    const auth = new Headers(init?.headers).get("authorization");
    const url = new URL(input);
    const path = url.pathname;
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    calls.push({ method, path, body });
    if (path === "/api/user/token-auth/") return body.email === EMAIL && body.password === PASSWORD ? json({ access_token: "jwt-sync" }) : json({ error: "ERROR_INVALID_CREDENTIALS" }, 400);
    if (auth !== "JWT jwt-sync") return json({ error: "ERROR_INVALID_TOKEN" }, 401);
    let m: RegExpExecArray | null;
    if (method === "GET" && path === "/api/workspaces/") return json(workspaces);
    if (method === "GET" && path === "/api/applications/") return json(databases.map(dbOut));
    if (method === "GET" && (m = /^\/api\/applications\/workspace\/(\d+)\/$/.exec(path))) return json(databases.filter((d) => d.workspaceId === Number(m![1])).map(dbOut));
    if (method === "GET" && path === "/api/database/tables/all-tables/") return json(tables.map((t) => ({ id: t.id, name: t.name, database_id: t.databaseId })));
    if (method === "GET" && (m = /^\/api\/database\/fields\/table\/(\d+)\/$/.exec(path))) return json(tableFields(Number(m[1])).map(fieldOut));
    if (method === "POST" && (m = /^\/api\/database\/webhooks\/table\/(\d+)\/$/.exec(path))) {
      const hook = { id: id(), tableId: Number(m[1]), url: String(body.url), headers: body.headers as Record<string, string>, events: body.events as string[] };
      webhooks.set(hook.id, hook);
      return json({ id: hook.id });
    }
    if (method === "DELETE" && (m = /^\/api\/database\/webhooks\/(\d+)\/$/.exec(path))) {
      return webhooks.delete(Number(m[1])) ? new Response(null, { status: 204 }) : json({ error: "ERROR_TABLE_WEBHOOK_DOES_NOT_EXIST" }, 404);
    }
    const rowPath = /^\/api\/database\/rows\/table\/(\d+)\/(?:(\d+)\/)?$/.exec(path);
    if (!rowPath) return json({ error: "not found" }, 404);
    const table = tables.find((t) => t.id === Number(rowPath[1]));
    if (!table) return json({ error: "ERROR_TABLE_DOES_NOT_EXIST" }, 404);
    const rowId = rowPath[2] ? Number(rowPath[2]) : null;
    if (method === "GET" && rowId === null) {
      let rows = [...table.rows.values()];
      const filters = url.searchParams.get("filters");
      if (filters) {
        const spec = JSON.parse(filters) as { filters: { field: string; type: string; value: string }[] };
        rows = rows.filter((r) => spec.filters.every((f) => String(r[f.field] ?? "") === f.value));
      }
      return json({ count: rows.length, next: null, results: rows });
    }
    if (method === "GET") {
      const row = table.rows.get(rowId!);
      return row ? json(row) : json({ error: "ERROR_ROW_DOES_NOT_EXIST" }, 404);
    }
    // Writes.
    if (state.onWrite) { const hook = state.onWrite; state.onWrite = null; await hook(); }
    const lose = state.lose;
    state.lose = null;
    if (lose === "before") throw new Error("ECONNRESET");
    let result: Response;
    if (method === "POST") {
      const row = blankRow(table);
      result = write(table, row, body) ?? json(row);
      if (result.ok) table.rows.set(row.id, row);
    } else if (method === "PATCH") {
      const row = table.rows.get(rowId!);
      if (!row) return json({ error: "ERROR_ROW_DOES_NOT_EXIST" }, 404);
      result = write(table, row, body) ?? json(row);
    } else if (method === "DELETE") {
      result = table.rows.delete(rowId!) ? new Response(null, { status: 204 }) : json({ error: "ERROR_ROW_DOES_NOT_EXIST" }, 404);
    } else {
      result = json({ error: "method" }, 405);
    }
    if (lose === "after") throw new Error("ETIMEDOUT");
    return result;
  };
  return { workspaces, databases, tables, fields, webhooks, calls, state, fetch, addField, id, blankRow, write };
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
  const { people, companies } = await import("@/lib/leads/schema");
  const { outreachCampaigns, suppressionList } = await import("@/lib/outreach/schema");
  const { baserowRowMap, baserowSyncConflicts, baserowSyncOutbox, baserowTables, baserowWorkspaces } = await import("@/lib/baserow/schema");
  const conn = await import("@/lib/baserow/connections.server");
  const structure = await import("@/lib/baserow/structure.server");
  const engine = await import("@/lib/baserow/sync/engine.server");
  const inbox = await import("@/lib/baserow/sync/inbox.server");
  const admin = await import("@/lib/baserow/sync/admin.server");
  const service = await import("@/lib/suppression/service");

  const fb = fakeBaserow();
  const opts = { fetch: fb.fetch };
  const outputs: unknown[] = [];
  const keep = <T>(value: T) => { outputs.push(value); return value; };

  function seed(workspaceName: string, databaseName: string, blueprint: (typeof BLUEPRINTS)[keyof typeof BLUEPRINTS]) {
    const ws = { id: fb.id(), name: workspaceName };
    fb.workspaces.push(ws);
    const database = { id: fb.id(), name: databaseName, workspaceId: ws.id };
    fb.databases.push(database);
    const ids = new Map<string, number>();
    for (const table of blueprint.tables) {
      const t = { id: fb.id(), name: table.name, databaseId: database.id, rows: new Map<number, Row>() };
      fb.tables.push(t);
      ids.set(table.name, t.id);
      fb.fields.push({ id: fb.id(), tableId: t.id, name: table.fields[0].name, type: fieldSpec(table.fields[0]).type as string, primary: true });
    }
    for (const table of blueprint.tables) {
      for (const field of table.fields.slice(1)) fb.addField(ids.get(table.name)!, fieldSpec(field, field.link ? ids.get(field.link.table) : undefined));
    }
    return (name: string) => fb.tables.find((t) => t.id === ids.get(name))!;
  }
  const leadsDb = seed("AgentSDR Leads & CRM", "Leads CRM", BLUEPRINTS.leads_crm);
  const campaignsDb = seed("AgentSDR Campaigns & Analytics", "Campaigns", BLUEPRINTS.campaigns);
  const T = { leads: leadsDb("Leads"), companies: leadsDb("Companies"), suppressions: leadsDb("Suppressions"), campaigns: campaignsDb("Campaigns"), emails: campaignsDb("Emails") };
  const rowWrites = (table: FakeTable) => fb.calls.filter((c) => c.method !== "GET" && c.path.startsWith(`/api/database/rows/table/${table.id}/`));
  const byAgentId = (table: FakeTable, entityId: string) => [...table.rows.values()].find((r) => r["AgentSDR ID"] === entityId);
  const sel = (row: Row | undefined, name: string) => (row?.[name] as { value?: string } | null)?.value ?? null;

  const tag = crypto.randomUUID().slice(0, 8);
  const [orgA] = await db.insert(organizations).values({ name: `Baserow Sync E2E A ${tag}`, slug: `baserow-sync-a-${tag}` }).returning();
  const [orgB] = await db.insert(organizations).values({ name: `Baserow Sync E2E B ${tag}`, slug: `baserow-sync-b-${tag}` }).returning();
  const A = <T>(fn: () => Promise<T>) => runInOrganization(orgA.id, fn);
  const B = <T>(fn: () => Promise<T>) => runInOrganization(orgB.id, fn);
  const tick = async () => keep(await engine.runBaserowSyncTick(opts));
  const outbox = (entityId: string) => db.select().from(baserowSyncOutbox).where(and(eq(baserowSyncOutbox.organizationId, orgA.id), eq(baserowSyncOutbox.entityId, entityId))).then((r) => r[0]);
  const mapOf = (entityId: string) => db.select().from(baserowRowMap).where(and(eq(baserowRowMap.organizationId, orgA.id), eq(baserowRowMap.entityId, entityId))).then((r) => r[0]);
  const openConflicts = (kind: import("@/lib/baserow/schema").BaserowConflictKind) => db.select().from(baserowSyncConflicts).where(and(eq(baserowSyncConflicts.organizationId, orgA.id), eq(baserowSyncConflicts.kind, kind), eq(baserowSyncConflicts.status, "open")));
  const registry = async (key: string) => (await db.select().from(baserowTables).where(and(eq(baserowTables.organizationId, orgA.id), eq(baserowTables.key, key))))[0];
  const dueNow = () => db.update(baserowSyncOutbox).set({ nextAttemptAt: new Date() }).where(eq(baserowSyncOutbox.organizationId, orgA.id));

  /** Delivers a row event the way Baserow's webhook would: through the route's own check, then the worker. */
  async function deliver(table: FakeTable, eventType: "rows.created" | "rows.updated" | "rows.deleted", rows: Row[] | number[]) {
    const reg = (await db.select().from(baserowTables).where(and(eq(baserowTables.organizationId, orgA.id), eq(baserowTables.baserowTableId, table.id))))[0];
    const hook = [...fb.webhooks.values()].find((h) => h.tableId === table.id);
    assert.ok(hook, `a webhook is registered for ${table.name}`);
    const payload = { table_id: table.id, event_id: crypto.randomUUID(), event_type: eventType,
      ...(eventType === "rows.deleted" ? { row_ids: rows as number[] } : { items: (rows as Row[]).map((r) => structuredClone(r)) }) };
    const accepted = await inbox.acceptBaserowWebhook(orgA.id, reg.id, hook.headers[inbox.BASEROW_WEBHOOK_HEADER], payload);
    assert.equal(accepted.status, 200);
    return A(() => inbox.drainBaserowEvents(opts));
  }

  try {
    // AgentSDR's data for organization A.
    const data = await A(async () => {
      const [acme] = await db.insert(companies).values({ organizationId: orgA.id, domain: `acme-${tag}.test`, name: "Acme", source: "e2e" }).returning();
      const person = (email: string, first: string, last: string, extra: Partial<typeof people.$inferInsert> = {}) =>
        db.insert(people).values({ organizationId: orgA.id, email, firstName: first, lastName: last, fullName: `${first} ${last}`, source: "e2e", ...extra }).returning().then((r) => r[0]);
      const ana = await person(`ana-${tag}@example.com`, "Ana", "Lima", { companyId: acme.id, title: "CTO" });
      const bob = await person(`bob-${tag}@example.com`, "Bob", "Stone", { title: "Engineer" });
      await service.suppress({ event: "manual_address", scope: "address", email: `blocked-${tag}@example.com`, note: "e2e", source: "e2e", actor: { type: "integration", ref: "e2e" } });
      const [block] = await db.select().from(suppressionList).where(and(eq(suppressionList.organizationId, orgA.id), eq(suppressionList.email, `blocked-${tag}@example.com`)));
      const [campaign] = await db.insert(outreachCampaigns).values({ organizationId: orgA.id, name: `Sync E2E ${tag}`, status: "draft" }).returning();
      return { acme, ana, bob, block, campaign };
    });
    const connection = keep(await A(() => conn.createBaserowConnection({ name: "Sync Cloud", origin: CLOUD, authMethod: "password", email: EMAIL, password: PASSWORD, makeDefault: true }, "e2e", opts)));
    for (const purpose of ["leads_crm", "campaigns"] as const) {
      await A(() => conn.assignBaserowWorkspace({ purpose, connectionId: connection.id }));
      const view = await A(() => structure.checkWorkspaceStructure(purpose, opts));
      assert.equal(view.result?.status, "ok", `${purpose} structure`);
    }

    console.log("Switched off (the default)");
    await check("versions bump on every change; nothing is queued while a workspace's sync is off", async () => {
      await A(() => db.update(people).set({ title: "Chief Technology Officer" }).where(eq(people.id, data.ana.id)));
      const [ana] = await db.select().from(people).where(eq(people.id, data.ana.id));
      assert.equal(Number(ana.version), Number(data.ana.version) + 1);
      const queued = await db.select().from(baserowSyncOutbox).where(eq(baserowSyncOutbox.organizationId, orgA.id));
      assert.equal(queued.length, 0);
      const result = await tick();
      assert.equal(rowWrites(T.leads).length, 0, `nothing written: ${JSON.stringify(result)}`);
    });

    console.log("Switching on");
    await check("switching on queues every row once and registers a webhook per two-way table", async () => {
      const result = keep(await A(() => admin.setBaserowSync("leads_crm", true, "e2e admin", opts)));
      assert.equal(result.queued, 4, "1 company, 2 people, 1 suppression");
      assert.deepEqual(result.webhooks.filter((w) => w.ok).map((w) => w.table).sort(), ["Companies", "Leads", "Suppressions"]);
      assert.equal(fb.webhooks.size, 3);
      for (const hook of fb.webhooks.values()) {
        assert.match(hook.url, /^https:\/\/agentsdr\.example\.test\/api\/webhooks\/baserow\?org=.*&table=/);
        assert.equal(hook.headers[inbox.BASEROW_WEBHOOK_HEADER].length, 64);
      }
      const [ws] = await db.select().from(baserowWorkspaces).where(and(eq(baserowWorkspaces.organizationId, orgA.id), eq(baserowWorkspaces.purpose, "leads_crm")));
      assert.equal(ws.syncEnabled, true);
      assert.equal(ws.syncEnabledBy, "e2e admin");
      const stored = await registry("leads");
      assert.ok(stored.webhookSecret && !stored.webhookSecret.includes(fb.webhooks.get(stored.webhookId!)!.headers[inbox.BASEROW_WEBHOOK_HEADER]), "secret stored encrypted");
    });

    console.log("AgentSDR → Baserow");
    await check("the first push creates each row with AgentSDR ID and Version; a link waits for its target", async () => {
      await tick();
      await dueNow();
      await tick();
      const ana = byAgentId(T.leads, data.ana.id)!;
      const acme = byAgentId(T.companies, data.acme.id)!;
      assert.equal(ana["Email"], data.ana.email);
      assert.equal(ana["Job Title"], "Chief Technology Officer");
      assert.equal(Number(ana["AgentSDR Version"]), Number(data.ana.version) + 1);
      assert.deepEqual((ana["Company"] as { id: number }[]).map((c) => c.id), [acme.id], "linked once the company row exists");
      assert.equal(sel(ana, "Outreach Eligibility"), "Eligible");
      assert.equal(sel(byAgentId(T.suppressions, data.block.id), "Status"), "Active");
      assert.equal(T.leads.rows.size, 2);
      for (const id of [data.ana.id, data.bob.id, data.acme.id, data.block.id]) assert.equal((await outbox(id)).status, "synced");
      assert.equal(rowWrites(T.leads).filter((c) => c.method === "POST").length, 2, "one create per lead");
    });
    await check("with nothing changed, a pass writes nothing (no echo)", async () => {
      const before = fb.calls.filter((c) => c.method !== "GET").length;
      await tick();
      assert.equal(fb.calls.filter((c) => c.method !== "GET").length, before);
    });
    await check("a change in AgentSDR writes only the fields that differ, plus ID and Version", async () => {
      await A(() => db.update(people).set({ title: "CEO", updatedAt: new Date() }).where(eq(people.id, data.ana.id)));
      const before = rowWrites(T.leads).length;
      await tick();
      const writes = rowWrites(T.leads).slice(before);
      assert.equal(writes.length, 1);
      assert.deepEqual(Object.keys(writes[0].body).sort(), ["AgentSDR ID", "AgentSDR Version", "Job Title"]);
      assert.equal(byAgentId(T.leads, data.ana.id)!["Job Title"], "CEO");
    });

    console.log("Baserow → AgentSDR");
    await check("a Baserow-owned field changed in Baserow is taken, and nothing is written back", async () => {
      const bobRow = byAgentId(T.leads, data.bob.id)!;
      fb.write(T.leads, bobRow, { "Job Title": "Staff Engineer" });
      const before = rowWrites(T.leads).length;
      const drained = await deliver(T.leads, "rows.updated", [bobRow]);
      assert.deepEqual([drained.events, drained.failed], [1, 0]);
      const [bob] = await db.select().from(people).where(eq(people.id, data.bob.id));
      assert.equal(bob.title, "Staff Engineer");
      await tick();
      assert.equal(rowWrites(T.leads).length, before, "the trigger queued the person, but nothing differs");
      assert.equal((await outbox(data.bob.id)).status, "synced");
    });
    await check("a redelivered event is stored once", async () => {
      const reg = await registry("leads");
      const hook = [...fb.webhooks.values()].find((h) => h.tableId === T.leads.id)!;
      const payload = { table_id: T.leads.id, event_id: "same-event", event_type: "rows.updated", items: [] };
      for (let i = 0; i < 2; i++) assert.equal((await inbox.acceptBaserowWebhook(orgA.id, reg.id, hook.headers[inbox.BASEROW_WEBHOOK_HEADER], payload)).status, 200);
      const [{ n }] = await db.execute<{ n: number }>(sql`select count(*)::int as n from crm_webhook_events where organization_id = ${orgA.id} and provider_event_key = ${`baserow:${reg.id}:same-event`}`);
      assert.equal(n, 1);
    });
    await check("an AgentSDR-owned field edited in Baserow is put back", async () => {
      const anaRow = byAgentId(T.leads, data.ana.id)!;
      fb.write(T.leads, anaRow, { "Outreach Eligibility": "Invalid email" });
      await deliver(T.leads, "rows.updated", [anaRow]);
      await tick();
      assert.equal(sel(byAgentId(T.leads, data.ana.id), "Outreach Eligibility"), "Eligible");
    });
    await check("ticking Do Not Contact in Baserow suppresses the person", async () => {
      const bobRow = byAgentId(T.leads, data.bob.id)!;
      fb.write(T.leads, bobRow, { "Do Not Contact": true });
      await deliver(T.leads, "rows.updated", [bobRow]);
      const [policy] = await db.execute<{ dnc: boolean }>(sql`select do_not_contact as dnc from crm_person_contact_policies where person_id = ${data.bob.id}`);
      assert.equal(policy?.dnc, true);
      const blocks = await db.select().from(suppressionList).where(and(eq(suppressionList.organizationId, orgA.id), eq(suppressionList.personId, data.bob.id)));
      assert.equal(blocks.length, 1);
      await tick();
      await dueNow();
      await tick();
      const row = byAgentId(T.leads, data.bob.id)!;
      assert.equal(row["Do Not Contact"], true);
      assert.equal(sel(row, "Lead Status"), "Do not contact");
      assert.equal(sel(row, "Outreach Eligibility"), "Person suppressed");
      assert.ok(byAgentId(T.suppressions, blocks[0].id), "the new suppression reaches the Suppressions table");
    });
    await check("a value AgentSDR refuses (a duplicate email) is a conflict, and AgentSDR's value is put back", async () => {
      const bobRow = byAgentId(T.leads, data.bob.id)!;
      fb.write(T.leads, bobRow, { "Email": data.ana.email });
      await deliver(T.leads, "rows.updated", [bobRow]);
      const [bob] = await db.select().from(people).where(eq(people.id, data.bob.id));
      assert.equal(bob.email, data.bob.email);
      assert.equal((await openConflicts("duplicate")).length, 1);
      await tick();
      assert.equal(byAgentId(T.leads, data.bob.id)!["Email"], data.bob.email);
    });

    console.log("Rows added in Baserow (§4)");
    let carolId = "";
    await check("a lead added in Baserow becomes a person; the push fills in its AgentSDR ID on the same row", async () => {
      const row = fb.blankRow(T.leads);
      fb.write(T.leads, row, { "Email": `Carol-${tag}@Example.com`, "First Name": "Carol", "Job Title": "COO" });
      T.leads.rows.set(row.id, row);
      await deliver(T.leads, "rows.created", [row]);
      const [carol] = await db.select().from(people).where(and(eq(people.organizationId, orgA.id), eq(people.email, `carol-${tag}@example.com`)));
      assert.ok(carol);
      assert.deepEqual([carol.source, carol.title, carol.firstName], ["baserow", "COO", "Carol"]);
      carolId = carol.id;
      const posts = rowWrites(T.leads).filter((c) => c.method === "POST").length;
      await tick();
      assert.equal(rowWrites(T.leads).filter((c) => c.method === "POST").length, posts, "no second row");
      assert.equal(T.leads.rows.get(row.id)!["AgentSDR ID"], carol.id);
      assert.equal(T.leads.rows.get(row.id)!["Job Title"], "COO");
    });
    await check("a row for a lead that already has one, a copied row and a row without an address are flagged, never imported", async () => {
      const dup = fb.blankRow(T.leads);
      fb.write(T.leads, dup, { "Email": data.ana.email });
      const copied = fb.blankRow(T.leads);
      fb.write(T.leads, copied, { "Email": `copy-${tag}@example.com`, "AgentSDR ID": data.bob.id });
      const empty = fb.blankRow(T.leads);
      fb.write(T.leads, empty, { "First Name": "Nobody" });
      for (const row of [dup, copied, empty]) T.leads.rows.set(row.id, row);
      const count = async () => (await db.select().from(people).where(eq(people.organizationId, orgA.id))).length;
      const before = await count();
      await deliver(T.leads, "rows.created", [dup, copied, empty]);
      assert.equal(await count(), before);
      assert.equal((await openConflicts("duplicate")).length, 2);
      assert.equal((await openConflicts("copied_row")).length, 1);
      assert.equal((await openConflicts("invalid_value")).length, 1);
      for (const row of [dup, copied, empty]) T.leads.rows.delete(row.id);
    });
    await check("a suppression added in Baserow blocks the address in AgentSDR", async () => {
      const row = fb.blankRow(T.suppressions);
      fb.write(T.suppressions, row, { "Email": `nope-${tag}@example.com` });
      T.suppressions.rows.set(row.id, row);
      await deliver(T.suppressions, "rows.created", [row]);
      const [block] = await db.select().from(suppressionList).where(and(eq(suppressionList.organizationId, orgA.id), eq(suppressionList.email, `nope-${tag}@example.com`)));
      assert.ok(block);
      assert.equal(block.source, "baserow_suppressions");
      await tick();
      assert.equal(sel(T.suppressions.rows.get(row.id), "Status"), "Active");
      assert.equal(T.suppressions.rows.get(row.id)!["AgentSDR ID"], block.id);
    });
    await check("a row added to a table that does not take them is flagged", async () => {
      await A(() => admin.setBaserowSync("campaigns", true, "e2e admin", opts));
      // Campaigns is two-way in the blueprint (edits are put back until draft edits arrive); Enrollments and Emails are push-only.
      assert.deepEqual([...fb.webhooks.values()].filter((h) => h.tableId !== T.leads.id && h.tableId !== T.companies.id && h.tableId !== T.suppressions.id).map((h) => h.tableId), [T.campaigns.id]);
      const emailsReg = await registry("emails");
      const ctx = await A(() => engine.tableContext(emailsReg.id, opts));
      const row = fb.blankRow(T.emails);
      const outcome = await A(() => engine.receiveRow(ctx, row));
      assert.equal(outcome, "flagged");
      assert.equal((await openConflicts("unauthorized_row")).length, 1);
      await tick();
      assert.equal(byAgentId(T.campaigns, data.campaign.id)?.["Name"], `Sync E2E ${tag}`);
      assert.equal(sel(byAgentId(T.campaigns, data.campaign.id), "Status"), "Draft");
    });

    console.log("Deletes");
    await check("a lead deleted in Baserow is kept in AgentSDR and waits for a person; Put back recreates it", async () => {
      const bobRow = byAgentId(T.leads, data.bob.id)!;
      T.leads.rows.delete(bobRow.id);
      await deliver(T.leads, "rows.deleted", [bobRow.id]);
      assert.ok((await mapOf(data.bob.id)).tombstonedAt);
      const [conflict] = await openConflicts("remote_delete");
      assert.equal(conflict.entityId, data.bob.id);
      assert.equal((await outbox(data.bob.id)).status, "manual_review");
      await A(() => db.update(people).set({ title: "Principal" }).where(eq(people.id, data.bob.id)));
      await tick();
      assert.equal(byAgentId(T.leads, data.bob.id), undefined, "not recreated on its own");
      await A(() => admin.resolveConflict(conflict.id, "recreate", "e2e admin"));
      await tick();
      const back = byAgentId(T.leads, data.bob.id)!;
      assert.equal(back["Job Title"], "Principal");
      assert.equal((await outbox(data.bob.id)).status, "synced");
    });
    await check("a suppression deleted in Baserow is put back by itself", async () => {
      const row = byAgentId(T.suppressions, data.block.id)!;
      T.suppressions.rows.delete(row.id);
      await deliver(T.suppressions, "rows.deleted", [row.id]);
      await tick();
      const again = byAgentId(T.suppressions, data.block.id)!;
      assert.ok(again && again.id !== row.id);
      assert.equal(again["Email"], data.block.email);
    });
    await check("a person deleted in AgentSDR removes the row", async () => {
      await A(() => db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.execute(sql`delete from lead_identities where person_id = ${carolId}`);
        await tx.execute(sql`delete from crm_person_contact_policies where person_id = ${carolId}`);
      }));
      await A(() => db.delete(people).where(eq(people.id, carolId)));
      await tick();
      assert.equal(byAgentId(T.leads, carolId), undefined);
      assert.ok((await mapOf(carolId)).tombstonedAt);
    });

    console.log("Lost answers, leases and stale writes (§3.2)");
    await check("a write whose answer is lost after it landed is uncertain, then confirmed by reading it back", async () => {
      await A(() => db.update(people).set({ title: "VP" }).where(eq(people.id, data.ana.id)));
      fb.state.lose = "after";
      await tick();
      assert.equal((await outbox(data.ana.id)).status, "uncertain");
      const writes = rowWrites(T.leads).length;
      await tick();
      assert.equal((await outbox(data.ana.id)).status, "synced");
      assert.equal(rowWrites(T.leads).length, writes, "never written twice");
      assert.equal(byAgentId(T.leads, data.ana.id)!["Job Title"], "VP");
    });
    await check("a write lost before it landed is found missing and written again", async () => {
      await A(() => db.update(people).set({ title: "SVP" }).where(eq(people.id, data.ana.id)));
      fb.state.lose = "before";
      await tick();
      assert.equal((await outbox(data.ana.id)).status, "uncertain");
      await tick();
      assert.equal((await outbox(data.ana.id)).status, "synced");
      assert.equal(byAgentId(T.leads, data.ana.id)!["Job Title"], "SVP");
    });
    await check("a worker that lost its lease cannot acknowledge; the expired lease makes the row uncertain", async () => {
      await A(() => db.update(people).set({ title: "President" }).where(eq(people.id, data.ana.id)));
      fb.state.onWrite = async () => { await db.update(baserowSyncOutbox).set({ leaseVersion: sql`${baserowSyncOutbox.leaseVersion} + 1` }).where(eq(baserowSyncOutbox.entityId, data.ana.id)); };
      await tick();
      const stuck = await outbox(data.ana.id);
      assert.equal(stuck.status, "processing", "the fenced acknowledgement changed nothing");
      assert.ok(stuck.requestStartedAt);
      await db.update(baserowSyncOutbox).set({ leaseUntil: new Date(Date.now() - 1000) }).where(eq(baserowSyncOutbox.id, stuck.id));
      assert.ok(await engine.expireLeases() >= 1);
      assert.equal((await outbox(data.ana.id)).status, "uncertain");
      await tick();
      assert.equal((await outbox(data.ana.id)).status, "synced");
    });
    await check("a late write carrying an older AgentSDR Version is repaired", async () => {
      const anaRow = byAgentId(T.leads, data.ana.id)!;
      fb.write(T.leads, anaRow, { "AgentSDR Version": 1, "Job Title": "Intern" });
      await deliver(T.leads, "rows.updated", [anaRow]);
      const [ana] = await db.select().from(people).where(eq(people.id, data.ana.id));
      assert.equal(ana.title, "President", "a stale row is not taken as a change");
      await tick();
      const fixed = byAgentId(T.leads, data.ana.id)!;
      assert.equal(fixed["Job Title"], "President");
      assert.equal(Number(fixed["AgentSDR Version"]), Number(ana.version));
    });

    console.log("Webhook checks");
    await check("a wrong secret, a wrong table or another organization is refused", async () => {
      const reg = await registry("leads");
      const payload = { table_id: T.leads.id, event_id: "x1", event_type: "rows.updated", items: [] };
      assert.equal((await inbox.acceptBaserowWebhook(orgA.id, reg.id, "f".repeat(64), payload)).status, 401);
      assert.equal((await inbox.acceptBaserowWebhook(orgA.id, reg.id, null, payload)).status, 401);
      const secret = [...fb.webhooks.values()].find((h) => h.tableId === T.leads.id)!.headers[inbox.BASEROW_WEBHOOK_HEADER];
      assert.equal((await inbox.acceptBaserowWebhook(orgA.id, reg.id, secret, { ...payload, table_id: T.companies.id })).status, 400);
      assert.equal((await inbox.acceptBaserowWebhook(orgB.id, reg.id, secret, payload)).status, 401);
      assert.equal((await inbox.acceptBaserowWebhook("not-a-uuid", reg.id, secret, payload)).status, 401);
    });

    console.log("Sync health and isolation");
    await check("Sync health shows the tables, the queue and what needs a person", async () => {
      const health = keep(await A(() => admin.baserowSyncHealth()));
      const leadsWs = health.workspaces.find((w) => w.purpose === "leads_crm")!;
      assert.equal(leadsWs.enabled, true);
      const leadsTable = leadsWs.tables.find((t) => t.key === "leads")!;
      assert.equal(leadsTable.webhook, true);
      assert.ok(leadsTable.rows >= 2);
      assert.ok(health.conflicts.length >= 4);
      assert.ok(health.conflicts.every((c) => c.kind));
    });
    await check("organization B sees, retries and resolves nothing of A's; its changes queue nothing of A's", async () => {
      const health = await B(() => admin.baserowSyncHealth());
      assert.deepEqual([health.workspaces.length, health.problems.length, health.conflicts.length], [0, 0, 0]);
      const [aConflict] = await openConflicts("duplicate");
      await assert.rejects(B(() => admin.resolveConflict(aConflict.id, "dismiss", "b")), /already resolved/);
      const anyRow = (await db.select().from(baserowSyncOutbox).where(eq(baserowSyncOutbox.organizationId, orgA.id)))[0];
      await db.update(baserowSyncOutbox).set({ status: "dead_letter" }).where(eq(baserowSyncOutbox.id, anyRow.id));
      await assert.rejects(B(() => admin.retryOutboxRow(anyRow.id)), /Nothing to retry/);
      await A(() => admin.retryOutboxRow(anyRow.id));
      await assert.rejects(B(() => admin.setBaserowSync("leads_crm", true, "b", opts)), /Point this workspace/);
      const before = (await db.select().from(baserowSyncOutbox)).length;
      await B(() => db.insert(people).values({ organizationId: orgB.id, email: data.ana.email, firstName: "Ana", source: "e2e" }));
      assert.equal((await db.select().from(baserowSyncOutbox)).length, before);
    });

    console.log("Switching off");
    await check("switching off removes the webhooks, stops queueing and stops taking events", async () => {
      const result = keep(await A(() => admin.setBaserowSync("leads_crm", false, "e2e admin", opts)));
      assert.equal(result.enabled, false);
      assert.deepEqual([...fb.webhooks.values()].map((h) => h.tableId), [T.campaigns.id], "only the still-synced Campaigns workspace keeps its webhook");
      const reg = await registry("leads");
      assert.equal(reg.webhookId, null);
      const before = await outbox(data.ana.id);
      await A(() => db.update(people).set({ title: "Founder" }).where(eq(people.id, data.ana.id)));
      const after = await outbox(data.ana.id);
      assert.equal(Number(after.desiredVersion), Number(before.desiredVersion));
      const writes = rowWrites(T.leads).length;
      await tick();
      assert.equal(rowWrites(T.leads).length, writes);
    });

    console.log("Secrets");
    await check("no password or webhook secret in any response, log line or registry row", async () => {
      const text = JSON.stringify(outputs) + logged.join("\n") + JSON.stringify(await A(() => admin.baserowSyncHealth()));
      assert.ok(!text.includes(PASSWORD), "password leaked");
      const hookSecrets = fb.calls.filter((c) => c.path.includes("/webhooks/table/")).map((c) => (c.body.headers as Record<string, string>)[inbox.BASEROW_WEBHOOK_HEADER]);
      assert.ok(hookSecrets.length >= 3);
      const stored = JSON.stringify(await db.execute(sql`select * from baserow_tables where organization_id = ${orgA.id}`));
      for (const secret of hookSecrets) {
        assert.ok(!text.includes(secret), "webhook secret leaked");
        assert.ok(!stored.includes(secret), "webhook secret stored in clear");
      }
    });

    console.log(`\n${passed} checks passed`);
  } finally {
    await cleanup([orgA.id, orgB.id]);
  }
}

async function cleanup(orgIds: string[]) {
  const { sql } = await import("drizzle-orm");
  const { db } = await import("@/lib/db");
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    for (const org of orgIds) {
      const personIds = sql`(select id from people where organization_id = ${org})`;
      await tx.execute(sql`delete from crm_events where person_id in ${personIds}`);
      await tx.execute(sql`delete from crm_person_contact_policies where person_id in ${personIds}`);
      for (const table of [
        "baserow_sync_conflicts", "baserow_sync_outbox", "baserow_row_map", "crm_webhook_events", "baserow_fields", "baserow_tables",
        "baserow_schema_migrations", "baserow_credential_versions", "baserow_workspaces", "baserow_connections", "baserow_quota_groups",
        "audit_events", "outreach_suppression_list", "lead_duplicate_reviews", "lead_identities", "discovery_identity_keys", "channel_settings",
      ]) {
        await tx.execute(sql`delete from ${sql.identifier(table)} where organization_id = ${org}`);
      }
      await tx.execute(sql`delete from outreach_campaign_revisions where campaign_id in (select id from outreach_campaigns where organization_id = ${org})`);
      await tx.execute(sql`delete from outreach_campaigns where organization_id = ${org}`);
      await tx.execute(sql`delete from people where organization_id = ${org}`);
      await tx.execute(sql`delete from companies where organization_id = ${org}`);
      await tx.execute(sql`delete from organizations where id = ${org}`);
    }
  });
}

main().then(() => process.exit(0)).catch((error) => {
  console.error(error);
  process.exit(1);
});

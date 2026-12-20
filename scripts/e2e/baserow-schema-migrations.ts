/**
 * Baserow schema migrations (Phase 11, docs/baserow-cloud/plan.md §10) end to
 * end on a local disposable database, against the fake Baserow: global fetch
 * throws for the whole run, so nothing reaches a live service.
 *
 *   bun run --conditions=react-server scripts/e2e/baserow-schema-migrations.ts
 *
 * Covers: a required field gone pauses the table (no attempt spent, nothing
 * nulled); Fix recreates it and refills it from PostgreSQL; a field only
 * Baserow held is reported lost; an optional synced field gone is skipped; a
 * renamed field is named; a deleted table is recreated and remapped; a new
 * blueprint version upgrades only through a verified Fix; a guided type
 * conversion previews, backs up, converts and verifies; organization B sees
 * none of it.
 *
 * Needs the Phase 1–11 tables (scripts/create-baserow-*.ts,
 * scripts/add-baserow-schema-conversions.ts). Creates two organizations,
 * removes everything it made, refuses a non-local DATABASE_URL.
 */
import assert from "node:assert/strict";
import { fakeBaserow, type Row } from "./fakeBaserow";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}
globalThis.fetch = (async (input: unknown) => {
  throw new Error(`Live network call attempted in a test: ${String(input).split("?")[0]}`);
}) as unknown as typeof fetch;
process.env.BETTER_AUTH_URL = "https://agentsdr.example.test";

const CLOUD = "https://api.baserow.io";
const PASSWORD = "Schema-Pass-word-654!";
const EMAIL = "schema@example.com";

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
  const { baserowFieldBackups, baserowRowMap, baserowSchemaMigrations, baserowSyncOutbox, baserowTables, baserowWorkspaces } = await import("@/lib/baserow/schema");
  const conn = await import("@/lib/baserow/connections.server");
  const structure = await import("@/lib/baserow/structure.server");
  const conversion = await import("@/lib/baserow/conversion.server");
  const engine = await import("@/lib/baserow/sync/engine.server");
  const admin = await import("@/lib/baserow/sync/admin.server");

  const fb = fakeBaserow({ email: EMAIL, password: PASSWORD });
  const opts = { fetch: fb.fetch };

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
  const leadsTable = () => fb.tables.find((t) => t.name === "Leads")!;
  const leadsField = (name: string) => fb.fields.find((f) => f.tableId === leadsTable().id && f.name === name);
  const byAgentId = (entityId: string) => [...leadsTable().rows.values()].find((r) => r["AgentSDR ID"] === entityId);
  /** Delete a field in Baserow: the field and every row's value go. */
  const deleteField = (name: string) => {
    const field = leadsField(name)!;
    fb.fields.splice(fb.fields.indexOf(field), 1);
    for (const row of leadsTable().rows.values()) delete row[name];
  };

  const tag = crypto.randomUUID().slice(0, 8);
  const [orgA] = await db.insert(organizations).values({ name: `Baserow Schema E2E A ${tag}`, slug: `baserow-schema-a-${tag}` }).returning();
  const [orgB] = await db.insert(organizations).values({ name: `Baserow Schema E2E B ${tag}`, slug: `baserow-schema-b-${tag}` }).returning();
  const A = <T>(fn: () => Promise<T>) => runInOrganization(orgA.id, fn);
  const B = <T>(fn: () => Promise<T>) => runInOrganization(orgB.id, fn);
  const outbox = (entityId: string) => db.select().from(baserowSyncOutbox).where(and(eq(baserowSyncOutbox.organizationId, orgA.id), eq(baserowSyncOutbox.entityId, entityId))).then((r) => r[0]);
  const registry = async (key: string) => (await db.select().from(baserowTables).where(and(eq(baserowTables.organizationId, orgA.id), eq(baserowTables.key, key))))[0];
  const workspace = async () => (await db.select().from(baserowWorkspaces).where(and(eq(baserowWorkspaces.organizationId, orgA.id), eq(baserowWorkspaces.purpose, "leads_crm"))))[0];
  const person = async (id: string) => (await db.select().from(people).where(eq(people.id, id)))[0];
  const setTitle = (id: string, title: string) => A(() => db.update(people).set({ title, updatedAt: new Date() }).where(eq(people.id, id)));
  /** Run the sync until nothing is due (each tick takes what is due now). */
  const drain = async (rounds = 4) => {
    for (let i = 0; i < rounds; i++) {
      await engine.runBaserowSyncTick(opts);
      await db.update(baserowSyncOutbox).set({ nextAttemptAt: sql`now()` })
        .where(and(eq(baserowSyncOutbox.organizationId, orgA.id), sql`${baserowSyncOutbox.status} in ('pending')`));
    }
  };
  const fix = () => A(() => structure.fixWorkspaceStructure("leads_crm", "e2e admin", opts));
  const lastFix = async () => (await A(() => structure.fixHistory("leads_crm")))[0];

  const original = { version: BLUEPRINTS.leads_crm.version, changes: BLUEPRINTS.leads_crm.changes };
  const leadsBlueprint = BLUEPRINTS.leads_crm.tables.find((t) => t.key === "leads")!;
  const originalFields = [...leadsBlueprint.fields];

  try {
    const data = await A(async () => {
      const make = (email: string, first: string, phone: string) =>
        db.insert(people).values({ organizationId: orgA.id, email, firstName: first, lastName: "Test", fullName: `${first} Test`, phone, title: "Founder", source: "e2e" }).returning().then((r) => r[0]);
      return {
        ana: await make(`ana-${tag}@example.com`, "Ana", "+1 555 010 1000"),
        bob: await make(`bob-${tag}@example.com`, "Bob", "+1 555 010 2000"),
        cy: await make(`cy-${tag}@example.com`, "Cy", "+1 555 010 3000"),
      };
    });
    const connection = await A(() => conn.createBaserowConnection({ name: "Schema Cloud", origin: CLOUD, authMethod: "password", email: EMAIL, password: PASSWORD, makeDefault: true }, "e2e", opts));
    await A(() => conn.assignBaserowWorkspace({ purpose: "leads_crm", connectionId: connection.id }));
    assert.equal((await A(() => structure.checkWorkspaceStructure("leads_crm", opts))).result?.status, "ok");
    await A(() => admin.setBaserowSync("leads_crm", true, "e2e admin", opts));
    await drain();
    for (const p of [data.ana, data.bob, data.cy]) assert.ok(byAgentId(p.id), `${p.firstName} pushed`);
    assert.equal((await workspace()).blueprintVersion, original.version, "a passing check stamps the version");
    const leadsReg = await registry("leads");

    console.log("A required field deleted in Baserow");
    await check("the table pauses: the push waits without spending an attempt, and nothing in PostgreSQL is emptied", async () => {
      deleteField("Email");
      engine.forgetFieldDetails();
      await setTitle(data.ana.id, "Paused Title");
      const attempts = (await outbox(data.ana.id)).attempts;
      const result = await engine.runBaserowSyncTick(opts);
      assert.equal(result.deferred, 1);
      const row = await outbox(data.ana.id);
      assert.equal(row.status, "retry_wait");
      assert.equal(row.errorCode, "table_paused");
      assert.equal(row.attempts, attempts, "attempt refunded");
      assert.match(row.error ?? "", /Email \(missing in Baserow\)/);
      assert.ok(row.nextAttemptAt && row.nextAttemptAt.getTime() > Date.now() + 4 * 60_000, "retried in about five minutes");
      assert.equal((await person(data.ana.id)).email, data.ana.email);
    });
    await check("reading the table (webhooks, reconcile) refuses too, naming the field", async () => {
      const error = await A(() => engine.tableContext(leadsReg.id, opts)).catch((e: unknown) => e);
      assert.ok(error instanceof engine.TablePaused);
      assert.match((error as Error).message, /Leads is paused: Email \(missing in Baserow\)/);
    });
    await check("Fix recreates it, resumes the table and refills every row's email from PostgreSQL", async () => {
      await fix();
      const run = await lastFix();
      assert.equal(run.kind, "fix");
      assert.equal(run.status, "applied");
      assert.ok(run.verifiedAt);
      assert.ok(run.refilled >= 3, `refilled ${run.refilled}`);
      assert.deepEqual(run.lost, [], "Email is synced, so nothing is lost");
      const row = await outbox(data.ana.id);
      assert.notEqual(row.status, "retry_wait", "the paused push resumed");
      await drain();
      for (const p of [data.ana, data.bob, data.cy]) assert.equal(byAgentId(p.id)!.Email, p.email);
      assert.equal(byAgentId(data.ana.id)!["Job Title"], "Paused Title");
      assert.equal((await outbox(data.ana.id)).status, "synced");
    });

    console.log("A field only Baserow held");
    await check("deleting it and running Fix recreates it empty and reports its values as lost", async () => {
      for (const row of leadsTable().rows.values()) row.Department = "Sales";
      deleteField("Department");
      await fix();
      const run = await lastFix();
      assert.deepEqual(run.lost, [{ table: "Leads", field: "Department", rows: 3 }]);
      assert.ok(leadsField("Department"));
      assert.equal(byAgentId(data.ana.id)!.Department, null);
    });

    console.log("An optional synced field deleted in Baserow");
    await check("the sync carries on without it: other changes go out, and no inbound row empties the phone", async () => {
      deleteField("Phone");
      engine.forgetFieldDetails();
      await setTitle(data.bob.id, "Still Syncing");
      await drain();
      assert.equal((await outbox(data.bob.id)).status, "synced");
      assert.equal(byAgentId(data.bob.id)!["Job Title"], "Still Syncing");
      const ctx = await A(() => engine.tableContext(leadsReg.id, opts));
      assert.ok(!ctx.managed.some((f) => f.name === "Phone"));
      const row = { ...byAgentId(data.bob.id)!, "Job Title": "Edited In Baserow" };
      await A(() => engine.receiveRow(ctx, row));
      const bob = await person(data.bob.id);
      assert.equal(bob.title, "Edited In Baserow");
      assert.equal(bob.phone, data.bob.phone, "phone untouched");
    });
    await check("Fix recreates the phone and fills it from PostgreSQL", async () => {
      await fix();
      await drain();
      for (const p of [data.ana, data.bob, data.cy]) assert.equal(byAgentId(p.id)!.Phone, p.phone);
    });

    console.log("A required field renamed in Baserow");
    await check("the pause names the new name so the person can rename it back; renaming back resumes", async () => {
      fb.changeField(leadsField("Email")!, { name: "E-mail" });
      engine.forgetFieldDetails();
      const error = await A(() => engine.tableContext(leadsReg.id, opts)).catch((e: unknown) => e);
      assert.ok(error instanceof engine.TablePaused);
      assert.match((error as Error).message, /Email \(renamed to "E-mail" in Baserow; give it back its name\)/);
      fb.changeField(fb.fields.find((f) => f.tableId === leadsTable().id && f.name === "E-mail")!, { name: "Email" });
      await A(() => structure.checkWorkspaceStructure("leads_crm", opts));
      const ctx = await A(() => engine.tableContext(leadsReg.id, opts));
      assert.ok(ctx.managed.some((f) => f.name === "Email"));
    });

    console.log("A table deleted in Baserow");
    await check("Fix recreates it, forgets the old row ids and pushes every lead again (no manual review)", async () => {
      const old = leadsTable();
      fb.tables.splice(fb.tables.indexOf(old), 1);
      for (let i = fb.fields.length - 1; i >= 0; i--) {
        if (fb.fields[i].tableId === old.id || fb.fields[i].link_row_table_id === old.id) fb.fields.splice(i, 1);
      }
      for (const t of fb.tables) for (const row of t.rows.values()) for (const key of Object.keys(row)) if (key === "Lead" || key === "Leads") delete row[key];
      await fix();
      const fresh = leadsTable();
      assert.notEqual(fresh.id, old.id);
      assert.equal((await registry("leads")).baserowTableId, fresh.id);
      const maps = await db.select().from(baserowRowMap).where(and(eq(baserowRowMap.organizationId, orgA.id), eq(baserowRowMap.tableId, leadsReg.id), sql`${baserowRowMap.baserowRowId} in ${[...old.rows.keys()]}`));
      assert.equal(maps.length, 0, "old row ids forgotten");
      await drain();
      for (const p of [data.ana, data.bob, data.cy]) {
        const row = byAgentId(p.id);
        assert.ok(row, `${p.firstName} pushed again`);
        assert.equal(row.Email, p.email);
      }
      const states = await db.select({ status: baserowSyncOutbox.status }).from(baserowSyncOutbox).where(eq(baserowSyncOutbox.organizationId, orgA.id));
      assert.ok(states.every((s) => s.status !== "manual_review" && s.status !== "dead_letter"), JSON.stringify(states));
    });

    console.log("A new blueprint version");
    await check("a check alone does not stamp it; Fix upgrades, verifies and records it", async () => {
      const mutable = BLUEPRINTS.leads_crm as { version: string; changes?: { version: string; notes: string[] }[] };
      const next = String(Number(original.version) + 1);
      mutable.version = next;
      mutable.changes = [...(original.changes ?? []).map((c) => ({ version: c.version, notes: [...c.notes] })), { version: next, notes: ["Leads gains Time Zone."] }];
      (leadsBlueprint.fields as unknown[]).splice(leadsBlueprint.fields.length - 4, 0, { ...originalFields.find((f) => f.name === "Location")!, key: "time_zone", name: "Time Zone" });
      const view = await A(() => structure.checkWorkspaceStructure("leads_crm", opts));
      assert.deepEqual(view.upgrade, { from: original.version, to: next, notes: ["Leads gains Time Zone."] });
      assert.equal((await workspace()).blueprintVersion, original.version, "not stamped by a check");
      await fix();
      const run = await lastFix();
      assert.equal(run.kind, "upgrade");
      assert.equal(run.fromVersion, original.version);
      assert.equal(run.toVersion, next);
      assert.ok(run.verifiedAt);
      assert.ok(leadsField("Time Zone"));
      assert.equal((await workspace()).blueprintVersion, next);
      const after = await A(() => structure.checkWorkspaceStructure("leads_crm", opts));
      assert.equal(after.upgrade, null);
    });

    console.log("Guided conversion");
    await check("a wrong type on a table with rows is not changed by Fix; it offers a conversion", async () => {
      const seniority = leadsField("Seniority")!;
      fb.changeField(seniority, { type: "text", select_options: undefined });
      const values = ["VP", "manager", "Chief Wizard"];
      [data.ana, data.bob, data.cy].forEach((p, i) => { byAgentId(p.id)!.Seniority = values[i]; });
      const view = await A(() => structure.checkWorkspaceStructure("leads_crm", opts));
      const skipped = view.plan?.skipped.find((s) => s.field === "seniority");
      assert.ok(skipped?.convert, JSON.stringify(view.plan?.skipped));
      assert.equal(skipped.convert.table, "leads");
      await fix();
      assert.equal(leadsField("Seniority")!.type, "text", "Fix leaves it");
    });
    let token = "";
    await check("the preview counts what converts and what would be lost, changing nothing", async () => {
      const preview = await A(() => conversion.previewConversion("leads_crm", "leads", "seniority", opts));
      assert.equal(preview.fromType, "text");
      assert.equal(preview.toType, "single_select");
      assert.deepEqual({ total: preview.summary.total, converted: preview.summary.converted, lost: preview.summary.lost, empty: preview.summary.empty }, { total: 3, converted: 2, lost: 1, empty: 0 });
      assert.equal(preview.summary.losses[0].value, "Chief Wizard");
      assert.match(preview.afterwards, /does not sync this field/);
      assert.equal(leadsField("Seniority")!.type, "text");
      token = preview.token;
    });
    await check("applying with a stale preview is refused", async () => {
      const error = await A(() => conversion.applyConversion("leads_crm", "leads", "seniority", "stale", "e2e admin", opts)).catch((e: unknown) => e);
      assert.equal((error as { status?: number }).status, 409);
      assert.equal(leadsField("Seniority")!.type, "text");
    });
    await check("applying backs up every value, converts the field, writes the converted values and verifies", async () => {
      const result = await A(() => conversion.applyConversion("leads_crm", "leads", "seniority", token, "e2e admin", opts));
      assert.equal(result.status, "applied");
      assert.ok(result.verified);
      assert.equal(result.written, 2);
      assert.deepEqual(result.mismatched, []);
      assert.equal(leadsField("Seniority")!.type, "single_select");
      assert.equal((byAgentId(data.ana.id)!.Seniority as { value: string }).value, "VP");
      assert.equal((byAgentId(data.bob.id)!.Seniority as { value: string }).value, "Manager");
      assert.equal(byAgentId(data.cy.id)!.Seniority, null);
      const backups = await db.select().from(baserowFieldBackups).where(and(eq(baserowFieldBackups.organizationId, orgA.id), eq(baserowFieldBackups.migrationId, result.migrationId)));
      assert.equal(backups.length, 3);
      const lost = backups.find((b) => b.outcome === "lost")!;
      assert.equal(lost.oldValue, "Chief Wizard");
      assert.equal(lost.entityId, data.cy.id);
      const [run] = await db.select().from(baserowSchemaMigrations).where(eq(baserowSchemaMigrations.id, result.migrationId));
      assert.equal(run.kind, "conversion");
      assert.equal(run.tableKey, "leads");
      assert.equal(run.fieldKey, "seniority");
      assert.ok(run.verifiedAt);
      const history = await A(() => conversion.conversionHistory("leads_crm"));
      assert.equal(history[0].id, result.migrationId);
      assert.equal(history[0].lost[0].value, "Chief Wizard");
      assert.ok((await A(() => structure.fixHistory("leads_crm"))).every((r) => r.id !== result.migrationId), "conversions are not listed as fixes");
    });
    await check("the field converted, a second conversion is refused", async () => {
      const error = await A(() => conversion.previewConversion("leads_crm", "leads", "seniority", opts)).catch((e: unknown) => e);
      assert.equal((error as { status?: number }).status, 409);
    });

    console.log("Isolation");
    await check("organization B can neither preview, convert nor read A's runs", async () => {
      const preview = await B(() => conversion.previewConversion("leads_crm", "leads", "seniority", opts)).catch((e: unknown) => e);
      assert.equal((preview as { status?: number }).status, 409);
      const apply = await B(() => conversion.applyConversion("leads_crm", "leads", "seniority", token, "b", opts)).catch((e: unknown) => e);
      assert.equal((apply as { status?: number }).status, 409);
      assert.deepEqual(await B(() => conversion.conversionHistory("leads_crm")), []);
      assert.deepEqual(await B(() => structure.fixHistory("leads_crm")), []);
      const fixed = await B(() => structure.fixWorkspaceStructure("leads_crm", "b", opts)).catch((e: unknown) => e);
      assert.equal((fixed as { status?: number }).status, 409);
    });

    console.log("PostgreSQL and secrets");
    await check("no lead lost an email, phone or name in PostgreSQL through any of it", async () => {
      for (const p of [data.ana, data.cy]) {
        const now = await person(p.id);
        assert.equal(now.email, p.email);
        assert.equal(now.phone, p.phone);
        assert.equal(now.firstName, p.firstName);
      }
    });
    await check("no password in any log line", async () => {
      assert.ok(!logged.join("\n").includes(PASSWORD));
    });

    console.log(`\n${passed} checks passed`);
  } finally {
    const mutable = BLUEPRINTS.leads_crm as { version: string; changes?: unknown };
    mutable.version = original.version;
    mutable.changes = original.changes;
    (leadsBlueprint.fields as unknown[]).splice(0, leadsBlueprint.fields.length, ...originalFields);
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
        "baserow_field_backups", "monitoring_checks", "baserow_rate_slots", "baserow_reconcile_cursors",
        "baserow_sync_conflicts", "baserow_sync_outbox", "baserow_row_map", "crm_webhook_events", "baserow_fields", "baserow_tables",
        "baserow_schema_migrations", "baserow_credential_versions", "baserow_workspaces", "baserow_connections", "baserow_quota_groups",
        "audit_events", "outreach_suppression_list", "lead_duplicate_reviews", "lead_identities", "discovery_identity_keys", "channel_settings",
      ]) {
        await tx.execute(sql`delete from ${sql.identifier(table)} where organization_id = ${org}`);
      }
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

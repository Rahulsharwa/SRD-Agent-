/**
 * Background imports and lead lists (Phase 9, docs/baserow-cloud/plan.md
 * §3.3, §3.6, scenarios §12 #12 and #28) end to end on a local disposable
 * database. Global fetch throws for the whole run; the Baserow part uses the
 * fake Baserow, so nothing reaches a live service and nothing is sent.
 *
 *   bun run --conditions=react-server scripts/e2e/imports-lists.ts
 *
 * Needs the Phase 1–9 tables (scripts/create-lead-lists-imports.ts last).
 * Creates two organizations, removes everything it made, refuses a non-local
 * DATABASE_URL.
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
const PASSWORD = "Imports-Pass-word-321!";
const EMAIL = "imports@example.com";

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

const csv = (lines: string[]) => new TextEncoder().encode(lines.join("\n") + "\n").buffer as ArrayBuffer;

async function main() {
  const { and, eq, sql } = await import("drizzle-orm");
  const { db } = await import("@/lib/db");
  const { organizations } = await import("@/lib/auth/schema");
  const { runInOrganization } = await import("@/lib/tenancy/scope");
  const { BLUEPRINTS, fieldSpec } = await import("@/lib/baserow/blueprints");
  const { companies, importChunks, importRuns, leadListMemberships, people } = await import("@/lib/leads/schema");
  const { suppressionList } = await import("@/lib/outreach/schema");
  const { baserowSyncOutbox, baserowTables } = await import("@/lib/baserow/schema");
  const inbox = await import("@/lib/baserow/sync/inbox.server");
  const runs = await import("@/lib/imports/runs.server");
  const { runImportTick } = await import("@/lib/imports/worker.server");
  const lists = await import("@/lib/leads/lists.server");
  const { addColumn } = await import("@/lib/leads/columns");
  const { listPeoplePage } = await import("@/lib/leads/records");
  const conn = await import("@/lib/baserow/connections.server");
  const structure = await import("@/lib/baserow/structure.server");
  const engine = await import("@/lib/baserow/sync/engine.server");
  const admin = await import("@/lib/baserow/sync/admin.server");

  const tag = crypto.randomUUID().slice(0, 8);
  const [orgA] = await db.insert(organizations).values({ name: `Imports E2E A ${tag}`, slug: `imports-a-${tag}` }).returning();
  const [orgB] = await db.insert(organizations).values({ name: `Imports E2E B ${tag}`, slug: `imports-b-${tag}` }).returning();
  const A = <T>(fn: () => Promise<T>) => runInOrganization(orgA.id, fn);
  const B = <T>(fn: () => Promise<T>) => runInOrganization(orgB.id, fn);
  const countPeople = async (org: string, like = `%${tag}%`) =>
    (await db.select({ n: sql<number>`count(*)::int` }).from(people).where(and(eq(people.organizationId, org), sql`${people.email} ilike ${like}`)))[0].n;
  /** Runs the worker until the run finishes (or `max` ticks). */
  async function drain(runId: string, max = 40) {
    for (let i = 0; i < max; i++) {
      await runImportTick({ maxChunks: 8 });
      const run = await A(() => runs.getImportRun(runId));
      if (run && ["completed", "completed_with_issues", "failed", "cancelled"].includes(run.status)) return run;
    }
    throw new Error(`run ${runId} did not finish`);
  }
  const upload = (name: string, buffer: ArrayBuffer, org = A) => org(() => runs.createImportRun({ name, buffer }, "E2E Tester"));

  try {
    const industry = await A(() => addColumn({ entity: "person", name: `Industry ${tag}`, type: "text" }));
    const seats = await A(() => addColumn({ entity: "person", name: `Seats ${tag}`, type: "number" }));
    const [acme] = await db.insert(companies).values({ organizationId: orgA.id, domain: `acme-${tag}.test`, name: "Acme", source: "e2e" }).returning();
    const [existing] = await db.insert(people).values({
      organizationId: orgA.id, email: `ana-${tag}@example.com`, firstName: "Ana", lastName: "Lima", fullName: "Ana Lima", companyId: acme.id, source: "e2e",
    }).returning();

    console.log("Upload and mapping (§3.6)");
    const ROWS = 1_200;
    const big = csv([
      `Email,First Name,Last Name,Company,Website,Industry ${tag},Seats ${tag}`,
      ...Array.from({ length: ROWS }, (_, i) => `lead${i}-${tag}@example.com,Lead,N${i},Bigco,bigco-${tag}.test,Software,${i % 7 === 0 ? "many" : i}`),
    ]);
    let bigRun: Awaited<ReturnType<typeof upload>>;
    await check("an upload stores the rows in chunks and writes nothing to the lead database", async () => {
      bigRun = await upload(`big-${tag}.csv`, big);
      assert.equal(bigRun.run.status, "uploaded");
      assert.equal(bigRun.run.totalRows, ROWS);
      assert.equal(bigRun.preview.length, 5);
      assert.equal(bigRun.duplicateOf, null);
      const chunks = await db.select().from(importChunks).where(eq(importChunks.runId, bigRun.run.id));
      assert.equal(chunks.length, Math.ceil(ROWS / 250));
      assert.equal(chunks.reduce((n, c) => n + (c.rows?.length ?? 0), 0), ROWS);
      assert.equal(await countPeople(orgA.id, `lead%-${tag}@example.com`), 0);
    });
    await check("headers are suggested per target, custom fields included", async () => {
      const leads = bigRun.suggestions.leads;
      assert.equal(leads.email, 0); assert.equal(leads.firstName, 1); assert.equal(leads.companyName, 3); assert.equal(leads.companyDomain, 4);
      assert.equal(leads[`custom:${industry.key}`], 5);
      assert.equal(leads[`custom:${seats.key}`], 6);
      assert.equal(bigRun.suggestions.companies.domain, 4);
      assert.deepEqual(bigRun.customFields.suppressions, []);
    });
    await check("a mapping missing the identity, or naming a column that does not exist, cannot start", async () => {
      await assert.rejects(A(() => runs.startImportRun(bigRun.run.id, { target: "leads", mapping: { firstName: 1 } }, "e2e")), /Email or LinkedIn URL/);
      await assert.rejects(A(() => runs.startImportRun(bigRun.run.id, { target: "leads", mapping: { email: 99 } }, "e2e")), /No such column/);
      await assert.rejects(A(() => runs.startImportRun(bigRun.run.id, { target: "companies", mapping: { domain: 4 }, list: { name: "Nope" } }, "e2e")), /Only leads/);
      assert.equal((await A(() => runs.getImportRun(bigRun.run.id)))!.status, "uploaded");
    });

    console.log("A big import, chunk by chunk (§12 #12)");
    await check("1,200 rows import in five chunks into a new list, with custom fields and a skipped-value report", async () => {
      const started = await A(() => runs.startImportRun(bigRun.run.id, { target: "leads", mapping: bigRun.suggestions.leads, list: { name: `Big list ${tag}` } }, "E2E Tester"));
      assert.equal(started.status, "queued");
      assert.equal(started.list?.name, `Big list ${tag}`);
      const first = await runImportTick({ maxChunks: 2 });
      assert.ok(first.chunks >= 2);
      const midway = (await A(() => runs.getImportRun(bigRun.run.id)))!;
      assert.equal(midway.status, "running");
      assert.ok(midway.processed >= 500 && midway.processed < ROWS, `partial progress ${midway.processed}`);
      const done = await drain(bigRun.run.id);
      assert.equal(done.status, "completed");
      assert.equal(done.processed, ROWS);
      assert.equal(done.inserted, ROWS);
      assert.equal(done.invalid, 0);
      assert.equal(await countPeople(orgA.id, `lead%-${tag}@example.com`), ROWS);
      const many = Math.ceil(ROWS / 7);
      assert.equal(done.report?.skippedTotal, many, "each unreadable number is reported, the row still imported");
      assert.ok(done.report!.skipped.length <= 200);
      assert.match(done.report!.skipped[0].reason, /Seats .*"many" is not a number; left empty/);
      const [sample] = await db.select().from(people).where(and(eq(people.organizationId, orgA.id), eq(people.email, `lead1-${tag}@example.com`)));
      assert.deepEqual(sample.custom, { [industry.key]: "Software", [seats.key]: 1 });
      const [skippedValue] = await db.select().from(people).where(and(eq(people.organizationId, orgA.id), eq(people.email, `lead0-${tag}@example.com`)));
      assert.deepEqual(skippedValue.custom, { [industry.key]: "Software" });
      const members = await db.select({ n: sql<number>`count(*)::int` }).from(leadListMemberships).where(eq(leadListMemberships.listId, done.list!.id));
      assert.equal(members[0].n, ROWS);
      const leftovers = await db.select().from(importChunks).where(and(eq(importChunks.runId, bigRun.run.id), sql`${importChunks.rows} is not null`));
      assert.equal(leftovers.length, 0, "stored rows are dropped once committed");
    });
    await check("a replayed chunk adds nothing: same people, same memberships", async () => {
      const [chunk] = await db.select().from(importChunks).where(and(eq(importChunks.runId, bigRun.run.id), eq(importChunks.chunkNumber, 0)));
      const rows = Array.from({ length: 250 }, (_, i) => [`lead${i}-${tag}@example.com`, "Lead", `N${i}`, "Bigco", `bigco-${tag}.test`, "Software", String(i)]);
      const before = await db.select().from(importRuns).where(eq(importRuns.id, bigRun.run.id)).then((r) => r[0]);
      await db.update(importRuns).set({ status: "running" }).where(eq(importRuns.id, bigRun.run.id));
      await db.update(importChunks).set({ status: "pending", rows, leaseUntil: null }).where(eq(importChunks.id, chunk.id));
      await runImportTick({ maxChunks: 1 });
      const after = (await A(() => runs.getImportRun(bigRun.run.id)))!;
      assert.equal(after.duplicates, before.duplicates + 250, "every replayed row matched an existing lead");
      assert.equal(after.inserted, before.inserted, "nobody new");
      assert.equal(await countPeople(orgA.id, `lead%-${tag}@example.com`), ROWS);
      const members = await db.select({ n: sql<number>`count(*)::int` }).from(leadListMemberships).where(eq(leadListMemberships.listId, after.list!.id));
      assert.equal(members[0].n, ROWS);
    });
    await check("the same file uploaded again is flagged", async () => {
      const again = await upload(`big-again-${tag}.csv`, big);
      assert.equal(again.duplicateOf?.id, bigRun.run.id);
      await A(() => runs.cancelImportRun(again.run.id));
    });

    console.log("Rows that cannot be imported, duplicates and review");
    await check("invalid rows are skipped and reported; existing leads count as duplicates; a same-name lead waits for review", async () => {
      const file = await upload(`mixed-${tag}.csv`, csv([
        "Email,Full Name,Company",
        `ana-${tag}@example.com,Ana Lima,Acme`,         // already a person: duplicate
        `not-an-email,Nobody,Acme`,                     // invalid
        `,No Identity,Acme`,                             // invalid: no email or LinkedIn
        `ana.lima-${tag}@example.com,Ana Lima,Acme`,     // new, but same name + company as Ana: review
        `ANA-${tag}@EXAMPLE.COM,Ana Lima,Acme`,          // the same address in capitals: duplicate
      ]));
      await A(() => runs.startImportRun(file.run.id, { target: "leads", mapping: { email: 0, fullName: 1, companyName: 2 } }, "e2e"));
      const done = await drain(file.run.id);
      assert.equal(done.status, "completed_with_issues");
      assert.equal(done.inserted, 1);
      assert.equal(done.duplicates, 2);
      assert.equal(done.invalid, 2);
      assert.equal(done.review, 1);
      assert.deepEqual(done.report?.skipped.map((s) => s.row), [3, 4], "the sheet's own row numbers");
      const [ana] = await db.select().from(people).where(eq(people.id, existing.id));
      assert.equal(ana.email, existing.email, "the existing person is still one row");
    });

    console.log("The same lead in two imports at once (§12 #28)");
    await check("two imports racing on the same leads make each person once; the second links to the first", async () => {
      const lines = ["Email,First Name", ...Array.from({ length: 30 }, (_, i) => `race${i}-${tag}@example.com,Racer`)];
      const one = await upload(`race-1-${tag}.csv`, csv(lines));
      const two = await upload(`race-2-${tag}.csv`, csv([...lines, `race-extra-${tag}@example.com,Extra`]));
      await A(() => runs.startImportRun(one.run.id, { target: "leads", mapping: { email: 0, firstName: 1 }, list: { name: `Race ${tag}` } }, "e2e"));
      await A(() => runs.startImportRun(two.run.id, { target: "leads", mapping: { email: 0, firstName: 1 }, list: { name: `race ${tag}` } }, "e2e"));
      await Promise.all([runImportTick({ maxChunks: 4 }), runImportTick({ maxChunks: 4 }), runImportTick({ maxChunks: 4 })]);
      const [a, b] = [await drain(one.run.id), await drain(two.run.id)];
      assert.equal(await countPeople(orgA.id, `race%-${tag}@example.com`), 31);
      assert.equal(a.inserted + b.inserted, 31, "each lead inserted by exactly one import");
      assert.equal(a.duplicates + b.duplicates, 30, "the other import linked to it");
      assert.equal(a.list?.id, b.list?.id, "a list name differing only in case is the same list");
      const members = await db.select({ n: sql<number>`count(*)::int` }).from(leadListMemberships).where(eq(leadListMemberships.listId, a.list!.id));
      assert.equal(members[0].n, 31, "one membership per person");
    });

    console.log("Companies and suppressions");
    await check("companies import by domain; suppressions block the address", async () => {
      const co = await upload(`companies-${tag}.csv`, csv(["Domain,Name", `https://www.newco-${tag}.test/about,NewCo`, `acme-${tag}.test,Acme Renamed`, "nonsense,Bad"]));
      await A(() => runs.startImportRun(co.run.id, { target: "companies", mapping: { domain: 0, name: 1 } }, "e2e"));
      const coDone = await drain(co.run.id);
      assert.deepEqual([coDone.inserted, coDone.duplicates, coDone.invalid], [1, 1, 1]);
      const [newco] = await db.select().from(companies).where(and(eq(companies.organizationId, orgA.id), eq(companies.domain, `newco-${tag}.test`)));
      assert.equal(newco?.name, "NewCo");

      const sup = await upload(`blocks-${tag}.csv`, csv(["Email,Reason", `blocked-${tag}@example.com,asked us`, "nope,bad"]));
      await assert.rejects(A(() => runs.startImportRun(sup.run.id, { target: "suppressions", mapping: { email: 0, [`custom:${industry.key}`]: 1 } }, "e2e")), /Unknown field/);
      await A(() => runs.startImportRun(sup.run.id, { target: "suppressions", mapping: { email: 0, note: 1 } }, "e2e"));
      const supDone = await drain(sup.run.id);
      assert.deepEqual([supDone.inserted, supDone.invalid], [1, 1]);
      const [block] = await db.select().from(suppressionList).where(and(eq(suppressionList.organizationId, orgA.id), eq(suppressionList.email, `blocked-${tag}@example.com`)));
      assert.equal(block?.scope, "address");
    });

    console.log("Cancel and housekeeping");
    await check("cancelling keeps what was committed and drops the rest", async () => {
      const file = await upload(`cancel-${tag}.csv`, csv(["Email", ...Array.from({ length: 600 }, (_, i) => `stop${i}-${tag}@example.com`)]));
      await A(() => runs.startImportRun(file.run.id, { target: "leads", mapping: { email: 0 } }, "e2e"));
      await runImportTick({ maxChunks: 1 });
      const cancelled = await A(() => runs.cancelImportRun(file.run.id));
      assert.equal(cancelled.status, "cancelled");
      await runImportTick({ maxChunks: 8 });
      const after = (await A(() => runs.getImportRun(file.run.id)))!;
      assert.equal(after.status, "cancelled");
      assert.equal(after.processed, 250);
      assert.equal(await countPeople(orgA.id, `stop%-${tag}@example.com`), 250);
      const stored = await db.select().from(importChunks).where(and(eq(importChunks.runId, file.run.id), sql`${importChunks.rows} is not null`));
      assert.equal(stored.length, 0);
    });
    await check("an upload never started within a day is expired", async () => {
      const file = await upload(`stale-${tag}.csv`, csv(["Email", `stale-${tag}@example.com`]));
      await db.update(importRuns).set({ createdAt: new Date(Date.now() - 25 * 3600_000) }).where(eq(importRuns.id, file.run.id));
      const tick = await runImportTick({ maxChunks: 0 });
      assert.ok(tick.expired >= 1);
      const run = (await A(() => runs.getImportRun(file.run.id)))!;
      assert.equal(run.status, "cancelled");
      assert.equal(run.error, "Not started within a day");
    });

    console.log("Lists");
    const raceList = (await A(() => lists.listLeadLists())).find((l) => l.name === `Race ${tag}`)!;
    await check("lists carry member counts; names are unique per organization, case-insensitively", async () => {
      assert.equal(raceList.members, 31);
      await assert.rejects(A(() => lists.createLeadList({ name: `  RACE ${tag} ` })), /already/);
      const other = await B(() => lists.createLeadList({ name: `Race ${tag}` }));
      assert.ok(other.id, "another organization may use the same name");
    });
    await check("adding people is once each, and only this organization's people", async () => {
      const [stranger] = await db.insert(people).values({ organizationId: orgB.id, email: `stranger-${tag}@example.com`, source: "e2e" }).returning();
      const added = await A(() => lists.addToLeadList(raceList.id, [existing.id, existing.id, stranger.id], { type: "person", ref: "e2e" }));
      assert.equal(added, 1);
      assert.equal(await A(() => lists.addToLeadList(raceList.id, [existing.id], { type: "person", ref: "e2e" })), 0);
      assert.equal(await A(() => lists.removeFromLeadList(raceList.id, [existing.id])), 1);
    });
    await check("the People list filters by list, within the organization", async () => {
      const inList = await A(() => listPeoplePage({ listId: raceList.id, limit: 100 }));
      assert.equal(inList.total, 31);
      const fromB = await B(() => listPeoplePage({ listId: raceList.id, limit: 100 }));
      assert.equal(fromB.total, 0);
    });

    console.log("Isolation");
    await check("another organization can neither see, start, cancel nor fill A's imports and lists", async () => {
      const file = await upload(`private-${tag}.csv`, csv(["Email", `private-${tag}@example.com`]));
      assert.equal(await B(() => runs.getImportRun(file.run.id)), null);
      assert.ok(!(await B(() => runs.listImportRuns(100))).some((r) => r.id === file.run.id));
      await assert.rejects(B(() => runs.startImportRun(file.run.id, { target: "leads", mapping: { email: 0 } }, "b")), /not found/i);
      await assert.rejects(B(() => runs.cancelImportRun(file.run.id)), /not found/i);
      await assert.rejects(B(() => runs.startImportRun(file.run.id, { target: "leads", mapping: { email: 0 }, list: { id: raceList.id } }, "b")), /not found/i);
      assert.ok(!(await B(() => lists.listLeadLists())).some((l) => l.id === raceList.id));
      await assert.rejects(B(() => lists.addToLeadList(raceList.id, [], { type: "person" })), /not found/i);
      await assert.rejects(B(() => lists.deleteLeadList(raceList.id)), /not found/i);
      const bRun = await upload(`b-${tag}.csv`, csv(["Email", `ana-${tag}@example.com`]), B);
      await B(() => runs.startImportRun(bRun.run.id, { target: "leads", mapping: { email: 0 } }, "b"));
      const bDone = await B(async () => { for (let i = 0; i < 10; i++) { await runImportTick(); const r = await runs.getImportRun(bRun.run.id); if (r?.status === "completed") return r; } return null; });
      assert.equal(bDone?.inserted, 1, "A's identical lead is not B's duplicate");
      assert.equal(await countPeople(orgA.id, `ana-${tag}@example.com`), 1);
      await A(() => runs.cancelImportRun(file.run.id));
    });

    console.log("Baserow: Lead Lists, Import History and Leads' lists (fake Baserow)");
    const fb = fakeBaserow({ email: EMAIL, password: PASSWORD });
    const opts = { fetch: fb.fetch };
    const wsRow = { id: fb.id(), name: "AgentSDR Leads & CRM" };
    fb.workspaces.push(wsRow);
    const database = { id: fb.id(), name: "Leads CRM", workspaceId: wsRow.id };
    fb.databases.push(database);
    const tableIds = new Map<string, number>();
    for (const table of BLUEPRINTS.leads_crm.tables) {
      const t = { id: fb.id(), name: table.name, databaseId: database.id, rows: new Map<number, Row>() };
      fb.tables.push(t);
      tableIds.set(table.name, t.id);
      fb.fields.push({ id: fb.id(), tableId: t.id, name: table.fields[0].name, type: fieldSpec(table.fields[0]).type as string, primary: true });
    }
    for (const table of BLUEPRINTS.leads_crm.tables) {
      for (const field of table.fields.slice(1)) fb.addField(tableIds.get(table.name)!, fieldSpec(field, field.link ? tableIds.get(field.link.table) : undefined));
    }
    const fakeTable = (name: string) => fb.tables.find((t) => t.id === tableIds.get(name))!;
    const byAgentId = (name: string, id: string) => [...fakeTable(name).rows.values()].find((r) => r["AgentSDR ID"] === id);
    await check("switching sync on pushes the lists, the import history and each lead's lists", async () => {
      const connection = await A(() => conn.createBaserowConnection({ name: "Imports Cloud", origin: CLOUD, authMethod: "password", email: EMAIL, password: PASSWORD, makeDefault: true }, "e2e", opts));
      await A(() => conn.assignBaserowWorkspace({ purpose: "leads_crm", connectionId: connection.id }));
      assert.equal((await A(() => structure.checkWorkspaceStructure("leads_crm", opts))).result?.status, "ok");
      await A(() => admin.setBaserowSync("leads_crm", true, "e2e admin", opts));
      for (let i = 0; i < 40; i++) {
        const result = await engine.runBaserowSyncTick(opts);
        await db.update(baserowSyncOutbox).set({ nextAttemptAt: sql`now()` }).where(eq(baserowSyncOutbox.organizationId, orgA.id));
        const [open] = await db.select({ n: sql<number>`count(*)::int` }).from(baserowSyncOutbox).where(and(eq(baserowSyncOutbox.organizationId, orgA.id), sql`${baserowSyncOutbox.status} in ('pending','running')`));
        if (!open.n && result) break;
      }
      const listRow = byAgentId("Lead Lists", raceList.id);
      assert.ok(listRow, "the list has a row");
      assert.equal(listRow["List"], `Race ${tag}`);
      assert.equal(Number(listRow["Members"]), 31);
      const racer = (await db.select().from(people).where(and(eq(people.organizationId, orgA.id), eq(people.email, `race0-${tag}@example.com`))))[0];
      const leadRow = byAgentId("Leads", racer.id);
      assert.ok(leadRow, "the lead has a row");
      assert.deepEqual((leadRow["Lead Lists"] as { id: number }[]).map((l) => l.id), [listRow.id], "linked to its list's row");
      const historyRow = byAgentId("Import History", bigRun.run.id);
      assert.ok(historyRow, "the import has a history row");
      assert.equal(Number(historyRow["Total Rows"]), ROWS);
      assert.equal((historyRow["Status"] as { value?: string } | null)?.value, "Completed");
      assert.match(String(historyRow["Column Mapping"]), /Email ← Email/);
      assert.ok(!byAgentId("Lead Lists", (await B(() => lists.listLeadLists()))[0].id), "B's list never reaches A's workspace");
    });
    await check("a list renamed in Baserow is renamed in AgentSDR; a name another list holds is refused", async () => {
      const table = fakeTable("Lead Lists");
      const hook = [...fb.webhooks.values()].find((h) => h.tableId === table.id);
      assert.ok(hook, "Lead Lists is two-way, so it has a webhook");
      const [reg] = await db.select().from(baserowTables).where(and(eq(baserowTables.organizationId, orgA.id), eq(baserowTables.baserowTableId, table.id)));
      const deliver = async (row: Row) => {
        const payload = { table_id: table.id, event_id: crypto.randomUUID(), event_type: "rows.updated", items: [structuredClone(row)] };
        assert.equal((await inbox.acceptBaserowWebhook(orgA.id, reg.id, hook.headers[inbox.BASEROW_WEBHOOK_HEADER], payload)).status, 200);
        await A(() => inbox.drainBaserowEvents(opts));
      };
      const row = byAgentId("Lead Lists", raceList.id)!;
      row["List"] = `Racers ${tag}`;
      await deliver(row);
      assert.equal((await A(() => lists.getLeadList(raceList.id)))?.name, `Racers ${tag}`);
      row["List"] = `big LIST ${tag}`;
      await deliver(row);
      assert.equal((await A(() => lists.getLeadList(raceList.id)))?.name, `Racers ${tag}`, "a duplicate name is not taken");
    });

    console.log("Copying an old Imported Leads table and remapping references (table 844)");
    await check("dry run writes nothing; apply copies the missing rows once and remaps research, approvals and campaign references", async () => {
      const { copyImportedLeadsTable, tableRefOf } = await import("@/lib/imported-leads/copyTable.server");
      const { saveProvider } = await import("@/lib/v2/provider-config");
      const { crmFields } = await import("@/lib/imported-leads/config");
      const dbToken = "imported-leads-token";
      const leadsFb = fakeBaserow({ email: EMAIL, password: PASSWORD, databaseToken: dbToken });
      const sdr = { id: leadsFb.id(), name: "SDR", databaseId: leadsFb.id(), rows: new Map<number, Row>() };
      leadsFb.tables.push(sdr);
      leadsFb.fields.push({ id: leadsFb.id(), tableId: sdr.id, name: "Name", type: "text", primary: true });
      for (const name of crmFields.slice(1)) leadsFb.addField(sdr.id, { name, type: name.includes("Research") || name.includes("Reason") ? "long_text" : "text" });
      const already = leadsFb.blankRow(sdr);
      Object.assign(already, { Name: "Bea Copy", Email: `bea-${tag}@example.com` });
      sdr.rows.set(already.id, already);

      const throwing = globalThis.fetch;
      globalThis.fetch = leadsFb.fetch as unknown as typeof fetch;
      try {
        await A(() => saveProvider("baserow", { secret: dbToken, values: { origin: CLOUD, workspace: "", databaseId: String(sdr.databaseId), tableId: String(sdr.id) } }));
        const oldRef = tableRefOf("http://localhost:8080", 844);
        const newRef = tableRefOf(CLOUD, sdr.id);
        await db.execute(sql`insert into lead_research (organization_id, subject_key, origin, status, digest, researched_at, expires_at)
          values (${orgA.id}, ${`baserow:${oldRef}:33`}, 'baserow', 'complete', 'd', now(), now() + interval '30 days'),
                 (${orgA.id}, ${`baserow:${oldRef}:34`}, 'baserow', 'complete', 'd', now(), now() + interval '30 days')`);
        await db.execute(sql`insert into initial_research_approvals (organization_id, lead_key, digest) values (${orgA.id}, ${`${oldRef}:35`}, 'd')`);
        const [linked] = await db.insert(people).values({ organizationId: orgA.id, email: `cal-${tag}@example.com`, source: "e2e", raw: { campaignBaserow: { tableRef: oldRef, rowId: 33 } } }).returning();
        const source: Record<string, string>[] = [
          { id: "33", Name: "Cal Copy", Email: `cal-${tag}@example.com`, Company: "Copyco", "Research Summary": "Long summary", Phone: "+1 555 0100" },
          { id: "34", Name: "Bea Copy", Email: `BEA-${tag}@example.com`, Company: "Copyco" },
          { id: "35", Name: "Dan Copy", "LinkedIn URL": `https://linkedin.com/in/dan-${tag}`, Company: "Copyco" },
        ];
        const input = { rows: source, source: { origin: "http://localhost:8080", tableId: 844 } };

        const dry = await A(() => copyImportedLeadsTable({ ...input, apply: false }));
        assert.equal(sdr.rows.size, 1, "a dry run creates nothing");
        assert.deepEqual(dry.rows.map((r) => r.action), ["create", "match", "create"]);
        assert.deepEqual(dry.remapped, { research: 2, approvals: 1, emails: 0, people: 1 });
        assert.deepEqual(dry.skippedColumns, ["Phone"], "a column the target lacks is reported, not sent");
        const [{ n: untouched }] = await db.execute<{ n: number }>(sql`select count(*)::int as n from lead_research where organization_id = ${orgA.id} and subject_key like ${`baserow:${oldRef}:%`}`);
        assert.equal(untouched, 2);

        const applied = await A(() => copyImportedLeadsTable({ ...input, apply: true }));
        assert.equal(sdr.rows.size, 3);
        const ids = Object.fromEntries(applied.rows.map((r) => [r.oldId, r.newId!]));
        assert.equal(ids[34], already.id, "the row already in the target is reused");
        assert.equal(sdr.rows.get(ids[33])?.["Research Summary"], "Long summary");
        const keys = (await db.execute<{ subject_key: string }>(sql`select subject_key from lead_research where organization_id = ${orgA.id} order by subject_key`)).map((r) => r.subject_key);
        assert.deepEqual(keys, [`baserow:${newRef}:${ids[33]}`, `baserow:${newRef}:${ids[34]}`].sort());
        const [approval] = await db.execute<{ lead_key: string }>(sql`select lead_key from initial_research_approvals where organization_id = ${orgA.id}`);
        assert.equal(approval.lead_key, `${newRef}:${ids[35]}`);
        const [person] = await db.select().from(people).where(eq(people.id, linked.id));
        assert.deepEqual((person.raw as { campaignBaserow: unknown }).campaignBaserow, { tableRef: newRef, rowId: ids[33] });

        const again = await A(() => copyImportedLeadsTable({ ...input, apply: true }));
        assert.equal(sdr.rows.size, 3, "re-running never duplicates");
        assert.ok(again.rows.every((r) => r.action === "match"));
        assert.deepEqual(again.remapped, { research: 0, approvals: 0, emails: 0, people: 0 });
        assert.ok(leadsFb.calls.every((c) => c.path.startsWith("/api/database/")), "only the database API was called");
      } finally {
        globalThis.fetch = throwing;
      }
    });
  } finally {
    await cleanup([orgA.id, orgB.id]);
  }
  console.log(`\n${passed} checks passed`);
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
      await tx.execute(sql`delete from grid_provider_credentials where provider_id in (select id from grid_providers where organization_id = ${org})`);
      for (const table of [
        "import_chunks", "lead_list_memberships", "import_runs", "lead_lists",
        "baserow_rate_slots", "baserow_reconcile_cursors", "baserow_sync_conflicts", "baserow_sync_outbox", "baserow_row_map", "crm_webhook_events",
        "baserow_fields", "baserow_tables", "baserow_schema_migrations", "baserow_credential_versions", "baserow_workspaces", "baserow_connections",
        "baserow_quota_groups", "audit_events", "outreach_suppression_list", "lead_duplicate_reviews", "lead_identities", "discovery_identity_keys",
        "channel_settings", "entity_columns", "lead_research", "initial_research_approvals", "api_usage_events", "grid_providers",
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

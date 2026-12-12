/**
 * Load test (docs/baserow-cloud/plan.md Phase 13, §12 #12, #13, #28): a
 * 10,000-row import worked by two workers at once, then the same file again,
 * while a second organization imports its own file. Prints timings.
 * Local disposable database; global fetch throws, nothing is sent.
 *
 *   bun run --conditions=react-server scripts/e2e/load-import.ts
 */
import assert from "node:assert/strict";
import { cleanupOrganizations } from "./cleanupOrganizations";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}
globalThis.fetch = (async (input: unknown) => {
  throw new Error(`Live network call attempted in a test: ${String(input).split("?")[0]}`);
}) as unknown as typeof fetch;

const ROWS = 10_000;
const B_ROWS = 300;
const csv = (lines: string[]) => new TextEncoder().encode(lines.join("\n") + "\n").buffer as ArrayBuffer;
const seconds = (since: number) => `${((performance.now() - since) / 1000).toFixed(1)} s`;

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

async function main() {
  const { and, eq, sql } = await import("drizzle-orm");
  const { db } = await import("@/lib/db");
  const { organizations } = await import("@/lib/auth/schema");
  const { runInOrganization } = await import("@/lib/tenancy/scope");
  const { importChunks, leadListMemberships, people } = await import("@/lib/leads/schema");
  const runs = await import("@/lib/imports/runs.server");
  const { runImportTick } = await import("@/lib/imports/worker.server");
  const { listPeoplePage } = await import("@/lib/leads/records");

  const tag = crypto.randomUUID().slice(0, 8);
  const [orgA] = await db.insert(organizations).values({ name: `Load A ${tag}`, slug: `load-a-${tag}` }).returning();
  const [orgB] = await db.insert(organizations).values({ name: `Load B ${tag}`, slug: `load-b-${tag}` }).returning();
  const A = <T>(fn: () => Promise<T>) => runInOrganization(orgA.id, fn);
  const B = <T>(fn: () => Promise<T>) => runInOrganization(orgB.id, fn);
  const countPeople = async (org: string) =>
    (await db.select({ n: sql<number>`count(*)::int` }).from(people).where(and(eq(people.organizationId, org), sql`${people.email} ilike ${`%${tag}%`}`)))[0].n;
  const finished = (status: string) => ["completed", "completed_with_issues", "failed", "cancelled"].includes(status);

  /** Two workers claim chunks side by side until both runs finish. */
  async function workTogether(runIds: { id: string; org: typeof A }[], max = 200) {
    for (let i = 0; i < max; i++) {
      await Promise.all([runImportTick({ maxChunks: 4 }), runImportTick({ maxChunks: 4 })]);
      const states = await Promise.all(runIds.map(({ id, org }) => org(() => runs.getImportRun(id))));
      if (states.every((s) => s && finished(s.status))) return states.map((s) => s!);
    }
    throw new Error("the imports did not finish");
  }

  const file = csv([
    "Email,First Name,Last Name,Company,Website,Job Title",
    ...Array.from({ length: ROWS }, (_, i) => `load${i}-${tag}@example.com,Load,N${i},Co ${i % 50},co${i % 50}-${tag}.test,Title ${i % 9}`),
  ]);
  const fileB = csv(["Email,First Name", ...Array.from({ length: B_ROWS }, (_, i) => `b${i}-${tag}@example.com,Bee`)]);

  try {
    console.log(`A ${ROWS.toLocaleString("en-US")}-row import, two workers, beside another organization's`);
    let t = performance.now();
    const upA = await A(() => runs.createImportRun({ name: `load-${tag}.csv`, buffer: file }, "Load Tester"));
    const upB = await B(() => runs.createImportRun({ name: `b-${tag}.csv`, buffer: fileB }, "Load Tester"));
    console.log(`    upload and chunking: ${seconds(t)}`);
    await check("the upload is stored in 250-row chunks and touches no lead", async () => {
      const chunks = await db.select({ n: sql<number>`count(*)::int` }).from(importChunks).where(eq(importChunks.runId, upA.run.id));
      assert.equal(chunks[0].n, ROWS / 250);
      assert.equal(await countPeople(orgA.id), 0);
    });

    await A(() => runs.startImportRun(upA.run.id, { target: "leads", mapping: upA.suggestions.leads, list: { name: `Load list ${tag}` } }, "Load Tester"));
    await B(() => runs.startImportRun(upB.run.id, { target: "leads", mapping: upB.suggestions.leads }, "Load Tester"));
    t = performance.now();
    const [doneA, doneB] = await workTogether([{ id: upA.run.id, org: A }, { id: upB.run.id, org: B }]);
    const firstPass = (performance.now() - t) / 1000;
    console.log(`    import: ${firstPass.toFixed(1)} s (${Math.round(ROWS / firstPass)} rows/s)`);
    await check("every row lands exactly once, in the list, with nothing left in the chunks", async () => {
      assert.equal(doneA.status, "completed");
      assert.equal(doneA.processed, ROWS);
      assert.equal(doneA.inserted, ROWS);
      assert.equal(doneA.invalid, 0);
      assert.equal(await countPeople(orgA.id), ROWS, "no row twice although two workers ran");
      const members = await db.select({ n: sql<number>`count(*)::int` }).from(leadListMemberships).where(eq(leadListMemberships.listId, doneA.list!.id));
      assert.equal(members[0].n, ROWS);
      const left = await db.select({ n: sql<number>`count(*)::int` }).from(importChunks).where(and(eq(importChunks.runId, upA.run.id), sql`${importChunks.rows} is not null`));
      assert.equal(left[0].n, 0);
    });
    await check("the other organization's import finished on its own, and each sees only its own", async () => {
      assert.equal(doneB.status, "completed");
      assert.equal(doneB.inserted, B_ROWS);
      assert.equal(await countPeople(orgB.id), B_ROWS);
      const asB = await B(() => listPeoplePage({ q: `load`, limit: 100 }));
      assert.equal(asB.rows.filter((r) => r.person.email?.includes(tag)).length, 0, "B finds none of A's leads");
      assert.equal(await B(() => runs.getImportRun(upA.run.id)), null, "B cannot open A's run");
      const listAsB = await B(() => listPeoplePage({ listId: doneA.list!.id, limit: 10 }));
      assert.equal(listAsB.total, 0, "B sees nothing through A's list id");
    });

    console.log("The same file again (§12 #28)");
    const again = await A(() => runs.createImportRun({ name: `load-again-${tag}.csv`, buffer: file }, "Load Tester"));
    await check("the repeat is recognised as a file already imported", async () => {
      assert.equal(again.duplicateOf?.id, upA.run.id);
    });
    await A(() => runs.startImportRun(again.run.id, { target: "leads", mapping: again.suggestions.leads }, "Load Tester"));
    t = performance.now();
    const [repeat] = await workTogether([{ id: again.run.id, org: A }]);
    console.log(`    repeat import: ${seconds(t)}`);
    await check("it creates no one: every row matches the lead already there", async () => {
      assert.ok(finished(repeat.status));
      assert.equal(repeat.processed, ROWS);
      assert.equal(repeat.inserted, 0);
      assert.equal(await countPeople(orgA.id), ROWS);
    });
  } finally {
    const t = performance.now();
    await cleanupOrganizations([orgA.id, orgB.id]);
    console.log(`    cleanup: ${seconds(t)}`);
  }
  console.log(`\n${passed} checks passed. Nothing left this machine.`);
}

main().then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});

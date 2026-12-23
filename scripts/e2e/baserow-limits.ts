/**
 * Baserow limits, reconciliation and monitoring (Phase 8,
 * docs/baserow-cloud/plan.md §3.3, §4, §9) end to end on a local disposable
 * database, against the fake Baserow: global fetch throws for the whole run,
 * so nothing reaches a live service, and no email or post is ever sent.
 *
 *   bun run --conditions=react-server scripts/e2e/baserow-limits.ts
 *
 * Needs the Phase 1–8 tables (scripts/create-baserow-*.ts,
 * create-identity-suppression-tables.ts, create-baserow-sync-tables.ts,
 * create-baserow-limits-monitoring.ts). Creates two organizations, removes
 * everything it made, refuses a non-local DATABASE_URL. Monitoring runs over
 * the whole database, so its platform rows are left as they were measured.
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
const PASSWORD = "Limits-Pass-word-321!";
const EMAIL = "limits@example.com";
const MINUTE = 60_000;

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
  const { suppressionList } = await import("@/lib/outreach/schema");
  const { baserowQuotaGroups, baserowRateSlots, baserowReconcileCursors, baserowSyncConflicts, baserowSyncOutbox, baserowTables } = await import("@/lib/baserow/schema");
  const { monitoringChecks } = await import("@/lib/monitoring/schema");
  const { BaserowLimitError } = await import("@/lib/baserow/client");
  const conn = await import("@/lib/baserow/connections.server");
  const structure = await import("@/lib/baserow/structure.server");
  const engine = await import("@/lib/baserow/sync/engine.server");
  const admin = await import("@/lib/baserow/sync/admin.server");
  const limiter = await import("@/lib/baserow/sync/limiter.server");
  const { runBaserowReconcile } = await import("@/lib/baserow/sync/reconcile.server");
  const { clearSuppressionFreshnessCache, suppressionFreshness } = await import("@/lib/suppression/freshness.server");
  const { runMonitoringChecks, monitoringView } = await import("@/lib/monitoring/checks.server");
  const service = await import("@/lib/suppression/service");

  const fb = fakeBaserow({ email: EMAIL, password: PASSWORD });
  const opts = { fetch: fb.fetch };

  // One Leads & CRM database in the fake, built from the blueprint.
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
  const fakeTable = (name: string) => fb.tables.find((t) => t.id === ids.get(name))!;
  const T = { leads: fakeTable("Leads"), suppressions: fakeTable("Suppressions") };
  const byAgentId = (table: typeof T.leads, entityId: string) => [...table.rows.values()].find((r) => r["AgentSDR ID"] === entityId);
  const rowRequests = () => fb.calls.filter((c) => c.path.startsWith("/api/database/rows/")).length;

  const tag = crypto.randomUUID().slice(0, 8);
  const [orgA] = await db.insert(organizations).values({ name: `Baserow Limits E2E A ${tag}`, slug: `baserow-limits-a-${tag}` }).returning();
  const [orgB] = await db.insert(organizations).values({ name: `Baserow Limits E2E B ${tag}`, slug: `baserow-limits-b-${tag}` }).returning();
  const A = <T>(fn: () => Promise<T>) => runInOrganization(orgA.id, fn);
  const B = <T>(fn: () => Promise<T>) => runInOrganization(orgB.id, fn);
  const tick = () => engine.runBaserowSyncTick(opts);
  const outbox = (entityId: string) => db.select().from(baserowSyncOutbox).where(and(eq(baserowSyncOutbox.organizationId, orgA.id), eq(baserowSyncOutbox.entityId, entityId))).then((r) => r[0]);
  const registry = async (key: string) => (await db.select().from(baserowTables).where(and(eq(baserowTables.organizationId, orgA.id), eq(baserowTables.key, key))))[0];
  const setTitle = (id: string, title: string) => A(() => db.update(people).set({ title, updatedAt: new Date() }).where(eq(people.id, id)));
  /** Reconcile as if `minutes` had passed: the cadence is decided from the cursor and this clock. */
  const reconcileAt = (minutes: number) => A(() => runBaserowReconcile({ ...opts, at: new Date(Date.now() + minutes * MINUTE), maxTables: 10 }));

  try {
    const data = await A(async () => {
      const person = (email: string, first: string) =>
        db.insert(people).values({ organizationId: orgA.id, email, firstName: first, lastName: "Test", fullName: `${first} Test`, source: "e2e" }).returning().then((r) => r[0]);
      const ana = await person(`ana-${tag}@example.com`, "Ana");
      const bob = await person(`bob-${tag}@example.com`, "Bob");
      await service.suppress({ event: "manual_address", scope: "address", email: `blocked-${tag}@example.com`, note: "e2e", source: "e2e", actor: { type: "integration", ref: "e2e" } });
      const [block] = await db.select().from(suppressionList).where(and(eq(suppressionList.organizationId, orgA.id), eq(suppressionList.email, `blocked-${tag}@example.com`)));
      return { ana, bob, block };
    });
    const connection = await A(() => conn.createBaserowConnection({ name: "Limits Cloud", origin: CLOUD, authMethod: "password", email: EMAIL, password: PASSWORD, makeDefault: true }, "e2e", opts));
    await A(() => conn.assignBaserowWorkspace({ purpose: "leads_crm", connectionId: connection.id }));
    assert.equal((await A(() => structure.checkWorkspaceStructure("leads_crm", opts))).result?.status, "ok");
    await A(() => admin.setBaserowSync("leads_crm", true, "e2e admin", opts));
    for (let i = 0; i < 3; i++) {
      await tick();
      await db.update(baserowSyncOutbox).set({ nextAttemptAt: sql`now()` }).where(eq(baserowSyncOutbox.organizationId, orgA.id));
    }
    assert.ok(byAgentId(T.leads, data.ana.id), "the first push landed");

    const group = (await A(() => limiter.quotaGroupFor(connection.id)))!;
    const groupRow = async () => (await db.select().from(baserowQuotaGroups).where(and(eq(baserowQuotaGroups.organizationId, orgA.id), eq(baserowQuotaGroups.id, group.quotaGroupId))))[0];
    const setGroup = (values: Partial<typeof baserowQuotaGroups.$inferInsert>) =>
      db.update(baserowQuotaGroups).set(values).where(and(eq(baserowQuotaGroups.organizationId, orgA.id), eq(baserowQuotaGroups.id, group.quotaGroupId)));
    const limits = await A(() => engine.currentSyncLimits());
    const rowsUrl = `${CLOUD}/api/database/rows/table/${T.leads.id}/`;
    const get = (fetcher: typeof fb.fetch) => fetcher(rowsUrl, { headers: { authorization: "JWT jwt-sync" } });

    console.log("Quota group semaphore (§3.3)");
    await check("no more requests at once than the quota group's max concurrency", async () => {
      await setGroup({ maxConcurrency: 2 });
      fb.state.delayMs = 80;
      fb.state.maxInflight = 0;
      const limited = limiter.limitedFetch({ ...group, maxConcurrency: 2 }, limits, fb.fetch);
      const answers = await Promise.all(Array.from({ length: 6 }, () => get(limited)));
      fb.state.delayMs = 0;
      assert.ok(answers.every((r) => r.ok));
      assert.equal(fb.state.maxInflight, 2, "two at a time, never more");
      const held = await db.select().from(baserowRateSlots).where(and(eq(baserowRateSlots.organizationId, orgA.id), sql`${baserowRateSlots.leaseUntil} > now()`));
      assert.equal(held.length, 0, "every slot released");
    });
    await check("when every slot is held, a request waits briefly and is refused as busy without reaching Baserow", async () => {
      await setGroup({ maxConcurrency: 1 });
      await db.insert(baserowRateSlots).values({ organizationId: orgA.id, quotaGroupId: group.quotaGroupId, slot: 1, holder: "another worker", leaseUntil: new Date(Date.now() + MINUTE) })
        .onConflictDoUpdate({ target: [baserowRateSlots.organizationId, baserowRateSlots.quotaGroupId, baserowRateSlots.slot], set: { holder: "another worker", leaseUntil: new Date(Date.now() + MINUTE) } });
      const before = rowRequests();
      const error = await get(limiter.limitedFetch({ ...group, maxConcurrency: 1 }, { ...limits, slotWaitMs: 300 }, fb.fetch)).catch((e: unknown) => e);
      assert.ok(error instanceof BaserowLimitError && error.reason === "busy");
      assert.equal(rowRequests(), before);
    });
    await check("a sync push refused for a busy slot is deferred and costs no attempt", async () => {
      await setTitle(data.ana.id, "Busy Title");
      const attempts = (await outbox(data.ana.id)).attempts;
      const result = await tick();
      assert.equal(result.deferred, 1);
      const row = await outbox(data.ana.id);
      assert.equal(row.status, "pending");
      assert.equal(row.attempts, attempts, "attempt refunded");
      assert.equal(row.errorCode, "busy");
      await db.delete(baserowRateSlots).where(eq(baserowRateSlots.organizationId, orgA.id));
      await setGroup({ maxConcurrency: 2 });
      await db.update(baserowSyncOutbox).set({ nextAttemptAt: sql`now()` }).where(eq(baserowSyncOutbox.organizationId, orgA.id));
      await tick();
      assert.equal((await outbox(data.ana.id)).status, "synced");
      assert.equal(byAgentId(T.leads, data.ana.id)!["Job Title"], "Busy Title");
    });

    console.log("Circuit breaker and Retry-After (§3.3)");
    await check(`${limits.circuitFailures} failures in a row open the circuit; then nothing reaches Baserow`, async () => {
      const limited = limiter.limitedFetch(group, limits, fb.fetch);
      fb.state.fail = { status: 503, times: limits.circuitFailures };
      for (let i = 0; i < limits.circuitFailures; i++) assert.equal((await get(limited)).status, 503);
      const g = await groupRow();
      assert.equal(g.circuitState, "open");
      assert.ok(g.cooldownUntil && g.cooldownUntil.getTime() > Date.now());
      assert.ok(logged.some((l) => l.includes("paused after")), "the opening is logged");
      const before = rowRequests();
      const error = await get(limited).catch((e: unknown) => e);
      assert.ok(error instanceof BaserowLimitError && error.reason === "circuit_open");
      assert.equal(rowRequests(), before);
    });
    await check("while the circuit is open, its rows are not claimed (no attempt spent) and its tables not reconciled", async () => {
      await setTitle(data.ana.id, "During Outage");
      const attempts = (await outbox(data.ana.id)).attempts;
      const result = await tick();
      assert.equal(result.pushed, 0);
      assert.equal((await outbox(data.ana.id)).attempts, attempts);
      assert.equal((await reconcileAt(30)).tables, 0);
    });
    await check("after the cooldown one probe goes through; a failed probe opens it again", async () => {
      await setGroup({ cooldownUntil: new Date(Date.now() - 1000) });
      fb.state.fail = { status: 502, times: 1 };
      const limited = limiter.limitedFetch(group, limits, fb.fetch);
      assert.equal((await get(limited)).status, 502);
      const g = await groupRow();
      assert.equal(g.circuitState, "open");
      assert.ok(g.cooldownUntil!.getTime() > Date.now());
    });
    await check("a successful probe closes the circuit and the waiting row syncs", async () => {
      await setGroup({ cooldownUntil: new Date(Date.now() - 1000) });
      await tick();
      const g = await groupRow();
      assert.equal(g.circuitState, "closed");
      assert.equal(g.consecutiveFailures, 0);
      assert.equal(g.cooldownUntil, null, "the probe window ends with the probe");
      assert.equal((await outbox(data.ana.id)).status, "synced");
      assert.equal(byAgentId(T.leads, data.ana.id)!["Job Title"], "During Outage");
    });
    await check("a 429's Retry-After pauses the whole quota group and the row waits at least that long", async () => {
      await setTitle(data.ana.id, "Rate Limited");
      fb.state.fail = { status: 429, times: 1, retryAfter: 120 };
      await tick();
      const row = await outbox(data.ana.id);
      assert.equal(row.status, "retry_wait");
      assert.ok(row.nextAttemptAt.getTime() >= Date.now() + 100_000, "the row waits ≥ Retry-After");
      const g = await groupRow();
      assert.equal(g.circuitState, "closed", "one 429 does not open the circuit");
      assert.ok(g.cooldownUntil && g.cooldownUntil.getTime() >= Date.now() + 100_000, "the group is paused for Retry-After");
      await setGroup({ cooldownUntil: null });
      await db.update(baserowSyncOutbox).set({ nextAttemptAt: sql`now()` }).where(eq(baserowSyncOutbox.organizationId, orgA.id));
      await tick();
      assert.equal((await outbox(data.ana.id)).status, "synced");
    });

    console.log("Reconciliation (§4)");
    await check("the first reconcile of each table is a full pass; it stamps last_reconciled_at", async () => {
      const result = await reconcileAt(0);
      const synced = ["leads", "companies", "lead_lists", "import_history", "suppressions", "discovery_campaigns", "discovered_leads"];
      assert.equal(result.full, synced.length, synced.join(", "));
      assert.equal(result.failed, 0);
      for (const key of synced) assert.ok((await registry(key)).lastReconciledAt, `${key} reconciled`);
      assert.equal((await reconcileAt(1)).tables, 0, "nothing is due a minute later");
    });
    await check("an incremental pass picks up an edit whose webhook never came", async () => {
      fb.write(T.leads, byAgentId(T.leads, data.bob.id)!, { "Job Title": "Missed Webhook" });
      const result = await reconcileAt(10);
      assert.equal(result.incremental, 2, "Leads and Suppressions every 5 min; Companies waits for 15");
      assert.equal(result.full, 0);
      const [bob] = await db.select().from(people).where(eq(people.id, data.bob.id));
      assert.equal(bob.title, "Missed Webhook");
    });
    await check("a full pass finds a row deleted in Baserow and a record Baserow never had", async () => {
      const blockRow = byAgentId(T.suppressions, data.block.id)!;
      T.suppressions.rows.delete(blockRow.id);
      const cara = await A(() => db.insert(people).values({ organizationId: orgA.id, email: `cara-${tag}@example.com`, firstName: "Cara", lastName: "Test", fullName: "Cara Test", source: "e2e" }).returning().then((r) => r[0]));
      await db.delete(baserowSyncOutbox).where(and(eq(baserowSyncOutbox.organizationId, orgA.id), eq(baserowSyncOutbox.entityId, cara.id)));
      const result = await reconcileAt(25 * 60);
      assert.equal(result.full, 7, "every leads_crm table");
      assert.ok(result.drift >= 2);
      assert.ok(await outbox(cara.id), "the missing record is queued again");
      await db.update(baserowSyncOutbox).set({ nextAttemptAt: sql`now()` }).where(eq(baserowSyncOutbox.organizationId, orgA.id));
      await tick();
      assert.ok(byAgentId(T.suppressions, data.block.id), "the deleted suppression is put back");
      assert.ok(byAgentId(T.leads, cara.id), "the missing lead is written");
    });
    await check("the same problem seen twice is one open conflict, not two", async () => {
      const copied = fb.blankRow(T.leads);
      fb.write(T.leads, copied, { "Email": `copy-${tag}@example.com`, "AgentSDR ID": data.bob.id });
      T.leads.rows.set(copied.id, copied);
      await reconcileAt(50 * 60);
      await reconcileAt(75 * 60);
      const open = await db.select().from(baserowSyncConflicts).where(and(eq(baserowSyncConflicts.organizationId, orgA.id), eq(baserowSyncConflicts.kind, "copied_row"), eq(baserowSyncConflicts.status, "open")));
      assert.equal(open.length, 1);
      T.leads.rows.delete(copied.id);
    });
    await check("sync health shows each table's last check and the circuit", async () => {
      const health = await A(() => admin.baserowSyncHealth());
      const w = health.workspaces[0];
      assert.equal(w.circuit.state, "closed");
      for (const t of w.tables) assert.ok(t.reconcile.at && !t.reconcile.error, `${t.name} checked`);
    });

    console.log("Suppression freshness (§3.4)");
    await check("freshness is current after a reconcile and pauses email once Suppressions is stale", async () => {
      clearSuppressionFreshnessCache(orgA.id);
      assert.equal((await A(() => suppressionFreshness())).state, "fresh");
      await db.update(baserowTables).set({ lastReconciledAt: new Date(Date.now() - 20 * MINUTE) }).where(eq(baserowTables.id, (await registry("suppressions")).id));
      clearSuppressionFreshnessCache(orgA.id);
      assert.equal((await A(() => suppressionFreshness())).state, "paused");
      assert.equal((await B(() => suppressionFreshness())).state, "not_applicable", "B has no Baserow: never paused by A's");
    });

    console.log("Monitoring (§9)");
    const orgRow = async (org: string, key: string) => (await db.select().from(monitoringChecks).where(and(eq(monitoringChecks.organizationId, org), eq(monitoringChecks.checkKey, key))))[0];
    const alerts = (key: string) => logged.filter((l) => l.startsWith("[monitoring]") && l.includes(key) && l.includes(orgA.id)).length;
    await check("a dead letter and stale freshness are recorded for that organization only, each alerted once", async () => {
      await db.update(baserowSyncOutbox).set({ status: "dead_letter", error: "e2e" }).where(and(eq(baserowSyncOutbox.organizationId, orgA.id), eq(baserowSyncOutbox.entityId, data.bob.id)));
      clearSuppressionFreshnessCache(orgA.id);
      await runMonitoringChecks();
      await runMonitoringChecks();
      assert.equal((await orgRow(orgA.id, "jobs.dead_letter"))?.status, "warning");
      assert.equal((await orgRow(orgA.id, "suppression.freshness"))?.status, "critical");
      assert.equal(alerts("jobs.dead_letter"), 1, "alerted on the change, not every run");
      assert.equal(alerts("suppression.freshness"), 1);
      assert.equal((await db.select().from(monitoringChecks).where(eq(monitoringChecks.organizationId, orgB.id))).length, 0);
      const platform = await db.select().from(monitoringChecks).where(sql`${monitoringChecks.organizationId} is null`);
      assert.ok(platform.some((r) => r.checkKey === "database.connections" && r.status !== "critical"));
    });
    await check("a cleared problem goes back to ok", async () => {
      await db.update(baserowSyncOutbox).set({ status: "synced", error: null }).where(and(eq(baserowSyncOutbox.organizationId, orgA.id), eq(baserowSyncOutbox.entityId, data.bob.id)));
      await runMonitoringChecks();
      const row = await orgRow(orgA.id, "jobs.dead_letter");
      assert.equal(row?.status, "ok");
      assert.equal(row?.firstFailedAt, null);
    });
    await check("an organization sees only its own checks; another's admin sees none of A's", async () => {
      const a = await monitoringView(orgA.id, false);
      assert.ok(a.organization.length > 0 && a.organization.every((r) => r.organizationId === orgA.id));
      assert.deepEqual([a.platform.length, a.others.length], [0, 0]);
      const b = await monitoringView(orgB.id, false);
      assert.equal(b.organization.length, 0);
      assert.deepEqual([b.platform.length, b.others.length], [0, 0]);
      const operator = await monitoringView(orgB.id, true);
      assert.ok(operator.others.some((r) => r.organizationId === orgA.id), "the platform operator sees other organizations' problems");
    });

    console.log("Isolation");
    await check("organization B reconciles, claims and sees nothing of A's", async () => {
      const reconciled = await B(() => runBaserowReconcile({ ...opts, at: new Date(Date.now() + 100 * 60 * MINUTE), maxTables: 10 }));
      assert.equal(reconciled.tables, 0);
      assert.equal((await B(() => admin.baserowSyncHealth())).workspaces.length, 0);
      const cursors = await db.select().from(baserowReconcileCursors).where(eq(baserowReconcileCursors.organizationId, orgB.id));
      assert.equal(cursors.length, 0);
    });

    console.log("Secrets");
    await check("no password in any log line", async () => {
      assert.ok(!logged.join("\n").includes(PASSWORD));
    });

    console.log(`\n${passed} checks passed`);
  } finally {
    fb.state.fail = null;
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
        "monitoring_checks", "baserow_rate_slots", "baserow_reconcile_cursors",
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

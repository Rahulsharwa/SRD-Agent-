/**
 * Analytics (Phase 10, docs/baserow-cloud/plan.md §3.7, §7 row limit) end to
 * end on a local disposable database: email events stored once, "first … at"
 * moving only earlier and correcting both days, the rebuild equal to the
 * incremental path, replies / positive replies / meetings / unsubscribes from
 * their sources, API usage per day, Daily Analytics and API Usage pushed to a
 * fake Baserow, the row limit holding back creates while updates continue,
 * and a second organization seeing none of it. Global fetch throws for the
 * whole run; nothing is sent.
 *
 *   bun run --conditions=react-server scripts/e2e/analytics.ts
 *
 * Needs scripts/create-analytics-tables.ts applied. Creates two
 * organizations, removes everything it made, refuses a non-local DATABASE_URL.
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
const PASSWORD = "Analytics-Pass-word-321!";
const EMAIL = "analytics@example.com";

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

const DAY = 86_400_000;
const dayOf = (offset: number, base = Date.now()) => new Date(base + offset * DAY).toISOString().slice(0, 10);
const at = (day: string, time: string) => new Date(`${day}T${time}Z`);
/** For raw SQL: postgres.js takes strings, not Dates, there. */
const iso = (day: string, time: string) => at(day, time).toISOString();

async function main() {
  const { and, eq, sql } = await import("drizzle-orm");
  const { db } = await import("@/lib/db");
  const { organizations } = await import("@/lib/auth/schema");
  const { runInOrganization } = await import("@/lib/tenancy/scope");
  const { people } = await import("@/lib/leads/schema");
  const { outreachCampaigns, outreachEmails, outreachLeads } = await import("@/lib/outreach/schema");
  const { apiUsageDaily, campaignDailyMetrics, emailEngagement, emailEvents } = await import("@/lib/analytics/schema");
  const { recordEmailEvent } = await import("@/lib/analytics/events.server");
  const { rebuildAnalytics } = await import("@/lib/analytics/metrics.server");
  const { runAnalyticsRollups } = await import("@/lib/analytics/jobs.server");
  const { dailyKey } = await import("@/lib/analytics/rules");
  const { BLUEPRINTS, fieldSpec } = await import("@/lib/baserow/blueprints");
  const { baserowSyncOutbox, baserowTables, baserowWorkspaces } = await import("@/lib/baserow/schema");
  const conn = await import("@/lib/baserow/connections.server");
  const structure = await import("@/lib/baserow/structure.server");
  const engine = await import("@/lib/baserow/sync/engine.server");
  const admin = await import("@/lib/baserow/sync/admin.server");

  const tag = crypto.randomUUID().slice(0, 8);
  const [orgA] = await db.insert(organizations).values({ name: `Analytics E2E A ${tag}`, slug: `analytics-a-${tag}` }).returning();
  const [orgB] = await db.insert(organizations).values({ name: `Analytics E2E B ${tag}`, slug: `analytics-b-${tag}` }).returning();
  const A = <T>(fn: () => Promise<T>) => runInOrganization(orgA.id, fn);
  const B = <T>(fn: () => Promise<T>) => runInOrganization(orgB.id, fn);
  // Days in UTC, so the expected days are plain.
  for (const org of [orgA.id, orgB.id]) {
    await db.execute(sql`insert into channel_settings (organization_id, channel, values) values (${org}, 'general', ${JSON.stringify({ timeZone: "UTC" })}::jsonb)
      on conflict do nothing`);
  }

  const D2 = dayOf(-2), D1 = dayOf(-1), D0 = dayOf(0);
  const range = { from: dayOf(-5), to: D0 };
  const metrics = async (campaignId: string, day: string, org = orgA.id) =>
    (await db.select().from(campaignDailyMetrics).where(and(eq(campaignDailyMetrics.organizationId, org), eq(campaignDailyMetrics.campaignId, campaignId),
      eq(campaignDailyMetrics.day, day))))[0] ?? null;
  const snapshot = async () => (await db.select().from(campaignDailyMetrics).where(eq(campaignDailyMetrics.organizationId, orgA.id)))
    .map((m) => [m.campaignId, m.day, m.sent, m.delivered, m.uniqueOpens, m.uniqueClicks, m.replies, m.positiveReplies, m.bounces, m.unsubscribes, m.meetings].join("|"))
    .filter((line) => !/\|0\|0\|0\|0\|0\|0\|0\|0\|0$/.test(line)).sort();

  try {
    const [campaign] = await db.insert(outreachCampaigns).values({ organizationId: orgA.id, name: `Analytics ${tag}` }).returning();
    const [ana] = await db.insert(people).values({ organizationId: orgA.id, email: `ana-${tag}@example.com`, firstName: "Ana", source: "e2e" }).returning();
    const [bo] = await db.insert(people).values({ organizationId: orgA.id, email: `bo-${tag}@example.com`, firstName: "Bo", source: "e2e" }).returning();
    const [leadAna] = await db.insert(outreachLeads).values({ campaignId: campaign.id, personId: ana.id }).returning();
    const [leadBo] = await db.insert(outreachLeads).values({ campaignId: campaign.id, personId: bo.id }).returning();
    const [toAna] = await db.insert(outreachEmails).values({ leadId: leadAna.id, stepNumber: 1, status: "sent", sentAt: at(D2, "10:00:00"), recipient: ana.email }).returning();
    const [toBo] = await db.insert(outreachEmails).values({ leadId: leadBo.id, stepNumber: 1, status: "sent", sentAt: at(D2, "11:00:00"), recipient: bo.email }).returning();
    const event = (emailId: string, id: string, type: "delivered" | "opened" | "clicked" | "bounced", when: Date, machine = false) =>
      A(() => recordEmailEvent({ emailId, provider: "emailit", providerEventId: `${id}-${tag}`, type, occurredAt: when, machine }));

    console.log("Email events and engagement (§3.7)");
    await check("an event is stored once; its redelivery changes nothing", async () => {
      const first = await event(toAna.id, "dlv-1", "delivered", at(D2, "10:01:00"));
      assert.deepEqual(first, { recorded: true, days: [D2] });
      const again = await event(toAna.id, "dlv-1", "delivered", at(D2, "10:01:00"));
      assert.deepEqual(again, { recorded: false, days: [] });
      assert.equal((await db.select().from(emailEvents).where(eq(emailEvents.emailId, toAna.id))).length, 1);
      const day = await metrics(campaign.id, D2);
      assert.equal(day?.sent, 2, "sends come from outreach_emails");
      assert.equal(day?.delivered, 1);
    });
    await check("a late open that happened earlier moves the unique open to its own day, correcting both days", async () => {
      assert.deepEqual(await event(toAna.id, "open-1", "opened", at(D1, "09:00:00")), { recorded: true, days: [D1] });
      assert.equal((await metrics(campaign.id, D1))?.uniqueOpens, 1);
      const moved = await event(toAna.id, "open-0", "opened", at(D2, "13:00:00"));
      assert.deepEqual(moved.days, [D1, D2]);
      assert.equal((await metrics(campaign.id, D1))?.uniqueOpens, 0, "the later day lost it");
      assert.equal((await metrics(campaign.id, D2))?.uniqueOpens, 1, "the earlier day has it");
      // A later open of the same email moves nothing.
      assert.deepEqual((await event(toAna.id, "open-2", "opened", at(D0, "08:00:00"), true)).days, []);
      const [engagement] = await db.select().from(emailEngagement).where(eq(emailEngagement.emailId, toAna.id));
      assert.equal(engagement.openCount, 3, "every open is counted");
      assert.equal(engagement.machineOpenCount, 1, "machine opens are flagged, not dropped");
      assert.equal(engagement.firstOpenedAt?.toISOString(), at(D2, "13:00:00").toISOString());
    });
    await check("clicks and bounces count once per email", async () => {
      await event(toAna.id, "clk-1", "clicked", at(D2, "14:00:00"));
      await event(toAna.id, "clk-2", "clicked", at(D2, "15:00:00"));
      await event(toBo.id, "bnc-1", "bounced", at(D2, "11:05:00"));
      await event(toBo.id, "bnc-2", "bounced", at(D2, "11:06:00"));
      const day = await metrics(campaign.id, D2);
      assert.equal(day?.uniqueClicks, 1);
      assert.equal(day?.bounces, 1);
    });
    await check("the rebuild from the sources equals the incremental path", async () => {
      const incremental = await snapshot();
      await db.delete(campaignDailyMetrics).where(eq(campaignDailyMetrics.organizationId, orgA.id));
      await A(() => rebuildAnalytics(range));
      assert.deepEqual(await snapshot(), incremental);
    });

    console.log("Replies, positive replies, meetings and unsubscribes (sources)");
    const [pipeline] = await db.execute<{ id: string }>(sql`insert into crm_pipelines (organization_id, name) values (${orgA.id}, ${`Pipe ${tag}`}) returning id`);
    const [record] = await db.execute<{ id: string }>(sql`insert into crm_records (organization_id, person_id, pipeline_id) values (${orgA.id}, ${ana.id}, ${pipeline.id}) returning id`);
    const [conversation] = await db.execute<{ id: string }>(sql`insert into crm_conversations (organization_id, crm_record_id, person_id, channel, account_ref)
      values (${orgA.id}, ${record.id}, ${ana.id}, 'email', 'e2e') returning id`);
    const inbound = async (key: string, when: Date) => (await db.execute<{ id: string }>(sql`insert into crm_conversation_messages
      (conversation_id, person_id, channel, account_ref, direction, idempotency_key, body_text, sent_at)
      values (${conversation.id}, ${ana.id}, 'email', 'e2e', 'inbound', ${`${key}-${tag}`}, 'Sounds good', ${when.toISOString()}) returning id`))[0].id;
    const classify = (messageId: string, status: string, category: string, createdAt: Date) => db.execute(sql`insert into crm_classifications
      (crm_record_id, message_id, expected_context_version, confidence, status, applied_category_key, created_at) values (${record.id}, ${messageId}, 1, 0.9, ${status}, ${category}, ${createdAt.toISOString()})`);
    let reply = "";
    await check("a reply counts once per email, on its day; positive by its current classification", async () => {
      reply = await inbound("r1", at(D1, "10:00:00"));
      await inbound("r2", at(D1, "12:00:00"));
      await classify(reply, "auto_applied", "interested", at(D1, "10:01:00"));
      await A(() => rebuildAnalytics(range));
      const day = await metrics(campaign.id, D1);
      assert.equal(day?.replies, 1, "a second reply to the same email is not another reply");
      assert.equal(day?.positiveReplies, 1);
    });
    await check("a reclassification moves the positive count", async () => {
      // As the CRM stores it: the same classification row, overridden.
      await db.execute(sql`update crm_classifications set status = 'overridden', applied_category_key = 'not_interested', updated_at = now() where message_id = ${reply}`);
      await A(() => rebuildAnalytics(range));
      const day = await metrics(campaign.id, D1);
      assert.equal(day?.replies, 1);
      assert.equal(day?.positiveReplies, 0);
    });
    await check("a meeting counts on its booking day; cancelled before it started, it is removed; rescheduled, it stays", async () => {
      const [meeting] = await db.execute<{ id: string }>(sql`insert into crm_meetings (organization_id, crm_record_id, person_id, start_at, end_at, booked_at)
        values (${orgA.id}, ${record.id}, ${ana.id}, ${iso(dayOf(3), "15:00:00")}, ${iso(dayOf(3), "15:30:00")}, ${iso(D1, "11:00:00")}) returning id`);
      await A(() => rebuildAnalytics(range));
      assert.equal((await metrics(campaign.id, D1))?.meetings, 1);
      await db.execute(sql`update crm_meetings set start_at = ${iso(dayOf(4), "15:00:00")}, end_at = ${iso(dayOf(4), "15:30:00")} where id = ${meeting.id}`);
      await A(() => rebuildAnalytics(range));
      assert.equal((await metrics(campaign.id, D1))?.meetings, 1, "a reschedule keeps it");
      await db.execute(sql`update crm_meetings set status = 'cancelled', cancelled_at = now() where id = ${meeting.id}`);
      await A(() => rebuildAnalytics(range));
      assert.equal((await metrics(campaign.id, D1))?.meetings, 0);
    });
    await check("an unsubscribe counts for the campaign that last emailed the person", async () => {
      await db.execute(sql`insert into outreach_suppression_list (organization_id, email, reason, created_at) values (${orgA.id}, ${bo.email}, 'unsubscribed', ${iso(D1, "09:30:00")})`);
      await A(() => rebuildAnalytics(range));
      assert.equal((await metrics(campaign.id, D1))?.unsubscribes, 1);
    });

    console.log("API usage per day");
    await check("requests, errors and USD cost per provider, action and day", async () => {
      await db.execute(sql`insert into api_usage_events (organization_id, provider, action, latency_ms, status, occurred_at, actual_cost, estimated_cost, currency) values
        (${orgA.id}, 'openrouter', 'crm:draft', 100, 'success', ${iso(D1, "08:00:00")}, 0.0125, null, 'USD'),
        (${orgA.id}, 'openrouter', 'crm:draft', 100, 'completed', ${iso(D1, "09:00:00")}, null, 0.01, null),
        (${orgA.id}, 'openrouter', 'crm:draft', 100, 'http_error', ${iso(D1, "10:00:00")}, null, null, null),
        (${orgA.id}, 'openrouter', 'crm:draft', 100, 'success', ${iso(D1, "11:00:00")}, 5, null, 'EUR')`);
      const summary = await runAnalyticsRollups(3);
      assert.ok(summary.organizations >= 1 && summary.failed === 0);
      const [usage] = await db.select().from(apiUsageDaily).where(and(eq(apiUsageDaily.organizationId, orgA.id), eq(apiUsageDaily.day, D1)));
      assert.equal(usage.requests, 4);
      assert.equal(usage.errors, 1);
      assert.equal(Number(usage.costUsd), 0.0225, "only USD (or unstated) costs add up");
    });

    console.log("Isolation");
    await check("another organization records nothing on these emails and counts nothing", async () => {
      assert.deepEqual(await B(() => recordEmailEvent({ emailId: toAna.id, provider: "emailit", providerEventId: `b-${tag}`, type: "clicked", occurredAt: new Date() })), { recorded: false, days: [] });
      await B(() => rebuildAnalytics(range));
      assert.equal((await db.select().from(campaignDailyMetrics).where(eq(campaignDailyMetrics.organizationId, orgB.id))).length, 0);
      assert.equal((await db.select().from(apiUsageDaily).where(eq(apiUsageDaily.organizationId, orgB.id))).length, 0);
      assert.equal((await db.select().from(emailEvents).where(eq(emailEvents.organizationId, orgB.id))).length, 0);
    });

    console.log("Baserow: Daily Analytics and API Usage (fake Baserow), and the row limit (§7)");
    const fb = fakeBaserow({ email: EMAIL, password: PASSWORD });
    const opts = { fetch: fb.fetch };
    const wsRow = { id: fb.id(), name: "AgentSDR Campaigns" };
    fb.workspaces.push(wsRow);
    const database = { id: fb.id(), name: "Campaigns", workspaceId: wsRow.id };
    fb.databases.push(database);
    const tableIds = new Map<string, number>();
    for (const table of BLUEPRINTS.campaigns.tables) {
      const t = { id: fb.id(), name: table.name, databaseId: database.id, rows: new Map<number, Row>() };
      fb.tables.push(t);
      tableIds.set(table.name, t.id);
      fb.fields.push({ id: fb.id(), tableId: t.id, name: table.fields[0].name, type: fieldSpec(table.fields[0]).type as string, primary: true });
    }
    for (const table of BLUEPRINTS.campaigns.tables) {
      for (const field of table.fields.slice(1)) fb.addField(tableIds.get(table.name)!, fieldSpec(field, field.link ? tableIds.get(field.link.table) : undefined));
    }
    const fakeTable = (name: string) => fb.tables.find((t) => t.id === tableIds.get(name))!;
    const byAgentId = (name: string, id: string) => [...fakeTable(name).rows.values()].find((r) => r["AgentSDR ID"] === id);
    const drain = async () => {
      for (let i = 0; i < 40; i++) {
        await engine.runBaserowSyncTick(opts);
        await db.update(baserowSyncOutbox).set({ nextAttemptAt: sql`now()` }).where(and(eq(baserowSyncOutbox.organizationId, orgA.id), sql`${baserowSyncOutbox.status} <> 'blocked'`));
        const [open] = await db.select({ n: sql<number>`count(*)::int` }).from(baserowSyncOutbox)
          .where(and(eq(baserowSyncOutbox.organizationId, orgA.id), sql`${baserowSyncOutbox.status} in ('pending','running','retry_wait')`));
        if (!open.n) return;
      }
    };
    const workspaceRows = async () => (await db.select().from(baserowWorkspaces).where(and(eq(baserowWorkspaces.organizationId, orgA.id), eq(baserowWorkspaces.purpose, "campaigns"))))[0];
    await check("switching sync on pushes each day's metrics, linked to its campaign, and the API usage", async () => {
      const connection = await A(() => conn.createBaserowConnection({ name: "Analytics Cloud", origin: CLOUD, authMethod: "password", email: EMAIL, password: PASSWORD, makeDefault: true }, "e2e", opts));
      await A(() => conn.assignBaserowWorkspace({ purpose: "campaigns", connectionId: connection.id }));
      assert.equal((await A(() => structure.checkWorkspaceStructure("campaigns", opts))).result?.status, "ok");
      await A(() => admin.setBaserowSync("campaigns", true, "e2e admin", opts));
      await drain();
      const campaignRow = byAgentId("Campaigns", campaign.id);
      assert.ok(campaignRow, "the campaign has a row");
      const daily = byAgentId("Daily Analytics", dailyKey({ campaignId: campaign.id, channel: "email", day: D2 }));
      assert.ok(daily, "the day has a row");
      assert.equal(Number(daily["Sent"]), 2);
      assert.equal(Number(daily["Unique Opens"]), 1);
      assert.equal(Number(daily["Bounced"]), 1);
      assert.equal((daily["Channel"] as { value?: string } | null)?.value, "Email");
      assert.equal(daily["Date"], D2);
      assert.deepEqual((daily["Campaign"] as { id: number }[]).map((l) => l.id), [campaignRow.id]);
      const usage = byAgentId("API Usage", `usage:openrouter:crm:draft:${D1}`);
      assert.ok(usage, "the usage day has a row");
      assert.equal((usage["Provider"] as { value?: string } | null)?.value, "OpenRouter");
      assert.equal(Number(usage["Requests"]), 4);
      assert.equal(Number(usage["Cost USD"]), 0.0225);
      const ws = await workspaceRows();
      assert.equal(ws.rowsUsed, [...fb.tables.filter((t) => t.databaseId === database.id)].reduce((n, t) => n + t.rows.size, 0), "rows used counts each create");
    });
    await check("at the row limit new rows wait while existing rows keep updating; raising it lets them through", async () => {
      const ws = await workspaceRows();
      await A(() => admin.setBaserowRowLimit("campaigns", ws.rowsUsed!, "e2e admin"));
      // A new day (a create) and a change to an existing day (an update).
      await event(toBo.id, "dlv-b", "delivered", at(D0, "07:00:00"));
      await event(toAna.id, "clk-late", "clicked", at(D2, "12:00:00"));
      await drain();
      const newKey = dailyKey({ campaignId: campaign.id, channel: "email", day: D0 });
      assert.ok(!byAgentId("Daily Analytics", newKey), "the new day has no row yet");
      const [held] = await db.select().from(baserowSyncOutbox).where(and(eq(baserowSyncOutbox.organizationId, orgA.id), eq(baserowSyncOutbox.entityId, newKey)));
      assert.equal(held.status, "blocked");
      assert.equal(held.errorCode, "row_limit");
      const updated = byAgentId("Daily Analytics", dailyKey({ campaignId: campaign.id, channel: "email", day: D2 }))!;
      assert.equal(Number(updated["Unique Clicks"]), 1, "the update went through");
      assert.equal((await workspaceRows()).rowsUsed, ws.rowsUsed, "updates do not take rows");
      const raised = await A(() => admin.setBaserowRowLimit("campaigns", ws.rowsUsed! + 10, "e2e admin"));
      assert.equal(raised.requeued, 1);
      await drain();
      assert.ok(byAgentId("Daily Analytics", newKey), "the new day arrived");
      assert.equal((await workspaceRows()).rowsUsed, ws.rowsUsed! + 1);
      await assert.rejects(A(() => admin.setBaserowRowLimit("campaigns", -3, "e2e admin")), /whole number/);
    });
    await check("the other organization's workspace and outbox hold nothing of this", async () => {
      assert.equal((await db.select().from(baserowSyncOutbox).where(eq(baserowSyncOutbox.organizationId, orgB.id))).length, 0);
      assert.equal((await db.select().from(baserowTables).where(eq(baserowTables.organizationId, orgB.id))).length, 0);
      await assert.rejects(B(() => admin.setBaserowRowLimit("campaigns", 5, "e2e admin")), /Point this workspace/);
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
      const campaignIds = sql`(select id from outreach_campaigns where organization_id = ${org})`;
      const leadIds = sql`(select id from outreach_leads where campaign_id in ${campaignIds})`;
      const conversationIds = sql`(select id from crm_conversations where organization_id = ${org})`;
      await tx.execute(sql`delete from crm_classifications where message_id in (select id from crm_conversation_messages where conversation_id in ${conversationIds})`);
      await tx.execute(sql`delete from crm_conversation_messages where conversation_id in ${conversationIds}`);
      await tx.execute(sql`delete from outreach_emails where lead_id in ${leadIds}`);
      await tx.execute(sql`delete from outreach_leads where campaign_id in ${campaignIds}`);
      await tx.execute(sql`delete from grid_provider_credentials where provider_id in (select id from grid_providers where organization_id = ${org})`);
      for (const table of [
        "email_events", "email_engagement", "campaign_daily_metrics", "api_usage_daily", "api_usage_events",
        "crm_meetings", "crm_conversations", "crm_records", "crm_pipelines",
        "baserow_rate_slots", "baserow_reconcile_cursors", "baserow_sync_conflicts", "baserow_sync_outbox", "baserow_row_map", "crm_webhook_events",
        "baserow_fields", "baserow_tables", "baserow_schema_migrations", "baserow_credential_versions", "baserow_workspaces", "baserow_connections",
        "baserow_quota_groups", "audit_events", "outreach_suppression_list", "outreach_campaigns", "channel_settings", "grid_providers",
      ]) {
        await tx.execute(sql`delete from ${sql.identifier(table)} where organization_id = ${org}`);
      }
      await tx.execute(sql`delete from people where organization_id = ${org}`);
      await tx.execute(sql`delete from organizations where id = ${org}`);
    }
  });
}

main().then(() => process.exit(0)).catch((error) => {
  console.error(error);
  process.exit(1);
});

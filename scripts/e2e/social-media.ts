/**
 * Social Media end to end, on a local database, with fake Baserow and Zernio
 * transports — no test reaches a live or paid service (global fetch is
 * replaced by one that throws for the whole run).
 *
 *   bun run --conditions=react-server scripts/e2e/social-media.ts
 *
 * Proves, against real PostgreSQL and the real service code:
 * existing content appears per platform; approval and feedback land in the
 * mapped Baserow fields; editing approved content withdraws the approval;
 * only approved dispatches are scheduled and published; IST slots without
 * double reservations; one dispatch per content × platform × account;
 * publishing sends the selected account and platform text; connection and
 * account tests never post; a lost response is retried without a second
 * post; provider failures and Baserow outages recover; duplicate webhook
 * events are ignored; analytics snapshots persist with unavailable metrics
 * marked; a second organization sees and changes nothing; no secret is
 * ever returned.
 *
 * Creates its own two organizations and removes everything it made.
 * Refuses to run unless DATABASE_URL points at localhost.
 */
import assert from "node:assert/strict";
import { and, eq, inArray } from "drizzle-orm";
import { DEFAULT_DISPATCH_FIELDS } from "@/lib/social/mapping";
import { CONTENT_TABLE, DISPATCH_TABLE, fakeBaserow, fakeZernio } from "../../tests/fixtures/social/fakes";
import { socialAssetRow } from "../../tests/fixtures/social/socialAssets";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}
process.env.BETTER_AUTH_URL ??= "http://localhost:3000";
process.env.BETTER_AUTH_SECRET ??= "e2e-secret-for-connect-state-signing";

// Nothing in this run may reach the network.
globalThis.fetch = (async (input: unknown) => {
  throw new Error(`Live network call attempted in a test: ${String(input).split("?")[0]}`);
}) as unknown as typeof fetch;

const { db } = await import("@/lib/db");
const { organizations } = await import("@/lib/auth/schema");
const { gridProviders } = await import("@/lib/grid/schema");
const { runInOrganization } = await import("@/lib/tenancy/scope");
const schema = await import("@/lib/social/schema");
const settings = await import("@/lib/social/settings.server");
const accounts = await import("@/lib/social/accounts.server");
const posts = await import("@/lib/social/posts.server");
const publisher = await import("@/lib/social/publisher.server");
const outbox = await import("@/lib/social/outbox.server");
const { socialBaserow } = await import("@/lib/social/baserow");
const { zernioClient } = await import("@/lib/social/zernio");

/* ------------------------------------------------------------------ helpers */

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
async function rejects(promise: Promise<unknown>, pattern: RegExp) {
  await assert.rejects(promise, (error: Error) => {
    assert.match(error.message, pattern);
    return true;
  });
}

const token = crypto.randomUUID().slice(0, 8);
const [orgA] = await db.insert(organizations).values({ name: `Social E2E A ${token}`, slug: `social-e2e-a-${token}` }).returning();
const [orgB] = await db.insert(organizations).values({ name: `Social E2E B ${token}`, slug: `social-e2e-b-${token}` }).returning();
const ZERNIO_KEY = `sk_e2e${"0a1b".repeat(8)}`;
const BASEROW_TOKEN = "e2eBaserowToken1234567890ABCDEFG";
const actor = { userId: "user-e2e", name: "Asha Reviewer" };
// Outbox rows are timestamped by PostgreSQL. Use tomorrow at 10:30 IST so
// this simulated clock remains ahead of real enqueue timestamps.
const NOW = new Date();
NOW.setUTCDate(NOW.getUTCDate() + 1);
NOW.setUTCHours(5, 0, 0, 0);
const testTime = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

const fb = fakeBaserow();
const fz = fakeZernio();
const deps = { baserow: socialBaserow("https://api.baserow.io", BASEROW_TOKEN, { fetch: fb.fetch }), zernio: zernioClient(ZERNIO_KEY, { fetch: fz.fetch }) };
const A = <T>(fn: () => Promise<T>) => runInOrganization(orgA.id, fn);
const B = <T>(fn: () => Promise<T>) => runInOrganization(orgB.id, fn);
const accountId = async (zernioId: string) => (await A(() => accounts.listAccounts())).find((a) => a.zernioAccountId === zernioId)!.id;
const dispatchesOf = (recordId: number) => A(() => db.select().from(schema.socialDispatches).where(and(eq(schema.socialDispatches.organizationId, orgA.id), eq(schema.socialDispatches.recordId, recordId))));

console.log("Social Media e2e");
try {
  await check("connections save after read-only checks; secrets are encrypted and never returned", async () => {
    await A(() => settings.saveBaserowConnection({ origin: "https://api.baserow.io", token: BASEROW_TOKEN }, fb.fetch));
    await A(() => settings.saveZernioConnection({ apiKey: ZERNIO_KEY }, fz.fetch));
    assert.equal(fb.state.writes.length, 0, "the Baserow check wrote nothing");
    assert.ok(fz.state.calls.every((c) => c.method === "GET"), "the Zernio check only read");
    const status = JSON.stringify(await A(async () => ({ b: await settings.connectionStatus("baserow"), z: await settings.connectionStatus("zernio") })));
    assert.ok(!status.includes(ZERNIO_KEY) && !status.includes(BASEROW_TOKEN), "status carries no secret");
    assert.match(status, /sk_…0a1b/);
    const [row] = await db.select({ config: gridProviders.config }).from(gridProviders).where(and(eq(gridProviders.organizationId, orgA.id), eq(gridProviders.key, "social-zernio")));
    assert.ok(!JSON.stringify(row.config).includes(ZERNIO_KEY), "config holds no secret (it is in the encrypted credentials row)");
  });

  await check("mapping validation gates writes; with review fields and a dispatch table it is writable", async () => {
    const check = await A(async () => settings.saveTableAndMapping({
      tableId: CONTENT_TABLE,
      mapping: { ...(await settings.loadSocialSettings()).mapping, dispatchTable: { tableId: DISPATCH_TABLE, fields: DEFAULT_DISPATCH_FIELDS } },
    }, fb.fetch));
    assert.deepEqual(check.problems, []);
    assert.equal((await A(() => settings.loadSocialSettings())).writesEnabled, true);
    await A(() => settings.saveSchedule({ timeZone: "Asia/Kolkata", slots: ["10:00", "18:00"], autoPost: true }, "admin@e2e"));
  });

  await check("accounts sync from Zernio; Test reads health only and never publishes", async () => {
    const list = await A(() => accounts.syncAccounts(fz.fetch));
    assert.equal(list.length, 5);
    assert.equal(list.filter((a) => a.isDefault).length, 4, "one default per platform");
    const before = fz.state.calls.length;
    const tested = await A(async () => accounts.testAccount(await accountId("z_li_1"), fz.fetch));
    assert.equal(tested.status, "active");
    assert.ok(fz.state.calls.slice(before).every((c) => c.method === "GET" && !c.path.startsWith("/v1/posts")), "no post during a test");
    assert.equal(fz.state.creates, 0);
    const authUrl = await A(() => accounts.startConnect("tiktok", fz.fetch));
    assert.match(authUrl, /^https:\/\/auth\.example\.com\/tiktok/);
  });

  await check("existing Baserow content appears with each platform's caption and media", async () => {
    const page = await A(() => posts.listPosts(deps.baserow, NOW));
    assert.equal(page.posts.length, 3);
    const p10 = page.posts.find((p) => p.recordId === 10)!;
    assert.deepEqual(p10.targets, ["instagram", "linkedin", "twitter", "googlebusiness"]);
    assert.match(p10.variants.find((v) => v.platform === "linkedin")!.caption, /LinkedIn caption 10/);
    assert.match(p10.variants.find((v) => v.platform === "instagram")!.media[0].url, /insta_10\.png$/);
    assert.equal(p10.review.status, "waiting_approval");
    assert.equal(p10.dispatches.length, 0, "nothing is scheduled before approval");
  });

  await check("approval → one dispatch per platform × account, each in its own IST slot", async () => {
    const ids = await Promise.all(["z_ig_1", "z_li_1", "z_li_2", "z_x_1"].map(accountId));
    const view = await A(() => posts.reviewPost(deps.baserow, actor, 10, { action: "approve", feedback: "Ship it", accountIds: ids }, NOW));
    assert.equal(view.review.status, "approved");
    assert.equal(view.dispatches.length, 4);
    assert.equal(new Set(view.dispatches.map((d) => d.id)).size, 4);
    assert.deepEqual(view.dispatches.map((d) => d.platform).sort(), ["instagram", "linkedin", "linkedin", "twitter"]);
    assert.ok(view.dispatches.every((d) => d.status === "scheduled" && d.scheduledFor === testTime(450).toISOString()), "18:00 IST, the next slot after 10:30 IST");
    // A second item for the same accounts takes the next free slot, not the reserved one.
    const second = await A(async () => posts.reviewPost(deps.baserow, actor, 12, { action: "approve", accountIds: [await accountId("z_li_1")] }, NOW));
    assert.equal(second.dispatches[0].scheduledFor, testTime(1410).toISOString(), "10:00 IST next day");
  });

  await check("approval, approver, time and feedback are written to the mapped Baserow fields (via the outbox)", async () => {
    await A(() => outbox.flushOutbox(deps.baserow, NOW));
    const row = fb.content.get(10)!;
    assert.equal(row["Approval Status"], 9001, "the Approved option");
    assert.equal(row["Approval Feedback"], "Ship it");
    assert.equal(row["Approved By"], "Asha Reviewer");
    assert.equal(row["Approved At"], NOW.toISOString());
    assert.equal(row["Publish Status"], "Scheduled 4");
    assert.equal(row["Insta Caption"], socialAssetRow(10)["Insta Caption"], "content columns untouched");
    const mirrored = [...fb.tables.get(DISPATCH_TABLE)!.values()];
    assert.equal(mirrored.length, 5, "one Baserow row per dispatch");
    assert.ok(mirrored.every((r) => r["Publish Status"] === "Scheduled" && r["Dispatch ID"] && r["Account ID"]));

    await A(() => posts.reviewPost(deps.baserow, actor, 11, { action: "request_changes", feedback: "Shorter LinkedIn copy, please" }, NOW));
    await rejects(A(() => posts.reviewPost(deps.baserow, actor, 11, { action: "reject" }, NOW)), /Say what needs to change/);
    await A(() => outbox.flushOutbox(deps.baserow, NOW));
    assert.equal(fb.content.get(11)!["Approval Status"], 9002);
    assert.equal(fb.content.get(11)!["Approval Feedback"], "Shorter LinkedIn copy, please");
  });

  await check("editing approved content withdraws the approval and the slots; it cannot publish", async () => {
    fb.content.get(10)!["Insta Caption"] = "Edited after approval";
    const page = await A(() => posts.listPosts(deps.baserow, NOW));
    const p10 = page.posts.find((p) => p.recordId === 10)!;
    assert.equal(p10.review.status, "waiting_approval");
    assert.equal(p10.review.invalidated, true);
    assert.ok(p10.review.contentUpdatedAt);
    assert.ok(p10.dispatches.every((d) => d.status === "waiting_approval" && d.scheduledFor === null));
    await rejects(A(() => publisher.publishDispatch(deps, p10.dispatches[0].id, "manual", NOW)), /Only scheduled dispatches/);
    await A(() => outbox.flushOutbox(deps.baserow, NOW));
    assert.equal(fb.content.get(10)!["Approval Status"], 9000, "Waiting Approval in Baserow");
    assert.equal(fb.content.get(10)!["Content Updated At"], p10.review.contentUpdatedAt);
    // Nothing published while waiting, even at the slot.
    const due = await A(() => publisher.publishDue(deps, testTime(480)));
    assert.equal(fz.state.creates, 0, JSON.stringify(due));
  });

  await check("publishing sends the selected account and that platform's text and media", async () => {
    const ids = await Promise.all(["z_ig_1", "z_li_1", "z_li_2", "z_x_1"].map(accountId));
    await A(() => posts.reviewPost(deps.baserow, actor, 10, { action: "approve", accountIds: ids }, NOW));
    const at = testTime(451);
    const summary = await A(() => publisher.publishDue(deps, at));
    assert.equal(summary.published, 4, JSON.stringify(summary));
    assert.equal(fz.state.creates, 4);
    const sent = [...fz.posts.values()];
    const li2 = sent.find((p) => p.platforms[0].accountId === "z_li_2")!;
    assert.equal(li2.platforms[0].platform, "linkedin");
    assert.match(li2.content, /^LinkedIn caption 10[\s\S]*Share your approach in the comments\.\n\n#AgenticAI #TechLeadership$/);
    const ig = sent.find((p) => p.platforms[0].accountId === "z_ig_1")!;
    assert.match(ig.content, /^Edited after approval/);
    assert.deepEqual(ig.mediaItems, [{ type: "image", url: "https://baserow-media.example.com/user_files/insta_10.png" }]);
    const rows = await dispatchesOf(10);
    assert.ok(rows.every((r) => r.status === "published" && r.zernioPostId && r.platformPostId && r.postUrl && r.publishedAt));
    // Already published: a second pass or a re-approval never posts again.
    await A(() => publisher.publishDue(deps, new Date(at.getTime() + 60_000)));
    await A(() => posts.reviewPost(deps.baserow, actor, 10, { action: "approve", accountIds: ids }, at));
    assert.equal(fz.state.creates, 4);
  });

  await check("a lost response is retried with the same Idempotency-Key: no second provider post", async () => {
    const [dispatch] = await dispatchesOf(12);
    fz.state.nextCreate.push("lose-response");
    const at = testTime(1411);
    await A(() => publisher.publishDue(deps, at));
    let [row] = await dispatchesOf(12);
    assert.equal(row.status, "failed");
    assert.equal(row.lastFailureDefinitive, false);
    assert.equal(fz.state.creates, 5, "Zernio did create it");
    const view = (await A(() => posts.listPosts(deps.baserow, at))).posts.find((p) => p.recordId === 12)!.dispatches[0];
    assert.equal(view.canRetry, true);
    await A(() => publisher.publishDispatch(deps, dispatch.id, "retry", new Date(at.getTime() + 60_000)));
    [row] = await dispatchesOf(12);
    assert.equal(row.status, "published");
    assert.equal(row.retryCount, 1);
    assert.equal(fz.state.creates, 5, "the retry replayed the original post");
    assert.equal([...fz.posts.values()].filter((p) => p.platforms[0].accountId === "z_li_1" && /caption 12/.test(p.content)).length, 1);
    // Past Zernio's 24-hour window an unknown outcome is not retried blindly.
    await A(() => db.update(schema.socialDispatches).set({ status: "failed", zernioPostId: null, lastFailureDefinitive: false, firstAttemptAt: testTime(-14_400) }).where(eq(schema.socialDispatches.id, dispatch.id)));
    await rejects(A(() => publisher.publishDispatch(deps, dispatch.id, "retry", at)), /24-hour duplicate protection has expired/);
  });

  await check("a provider failure retries automatically through Zernio's retry, not a new create", async () => {
    const view = await A(async () => posts.reviewPost(deps.baserow, actor, 11, { action: "approve", accountIds: [await accountId("z_gbp_1")] }, NOW));
    const at = new Date(view.dispatches[0].scheduledFor!);
    fz.state.nextCreate.push("platform-fail");
    await A(() => publisher.publishDue(deps, new Date(at.getTime() + 1_000)));
    let [row] = await dispatchesOf(11);
    assert.equal(row.status, "failed");
    assert.equal(row.lastErrorCategory, "platform_error");
    assert.ok(row.nextAttemptAt, "an automatic retry is scheduled");
    const creates = fz.state.creates;
    await A(() => publisher.publishDue(deps, new Date(row.nextAttemptAt!.getTime() + 1_000)));
    [row] = await dispatchesOf(11);
    assert.equal(row.status, "published");
    assert.equal(fz.state.creates, creates, "no new create");
    assert.ok(fz.state.calls.some((c) => c.path === `/v1/posts/${row.zernioPostId}/retry`));
  });

  await check("a Baserow outage delays work without losing it or spending attempts", async () => {
    await A(() => db.update(schema.socialReviews).set({ status: "waiting_approval" }).where(and(eq(schema.socialReviews.organizationId, orgA.id), eq(schema.socialReviews.recordId, 12))));
    fb.content.get(12)!["X caption"] = "X caption 12 v2";
    const ids = [await accountId("z_x_1")];
    const view = await A(() => posts.reviewPost(deps.baserow, actor, 12, { action: "approve", accountIds: ids }, NOW));
    const dispatch = view.dispatches.find((d) => d.platform === "twitter")!;
    fb.state.down = true;
    const at = new Date(new Date(dispatch.scheduledFor!).getTime() + 1_000);
    const summary = await A(() => publisher.publishDue(deps, at));
    assert.equal(summary.deferred, 1);
    let [row] = (await dispatchesOf(12)).filter((d) => d.id === dispatch.id);
    assert.equal(row.status, "scheduled");
    assert.equal(row.attemptCount, 0, "no attempt spent while Baserow is down");
    const flush = await A(() => outbox.flushOutbox(deps.baserow, at));
    assert.ok(flush.failed > 0 && flush.sent === 0);
    const pending = await A(() => db.select().from(schema.socialOutbox).where(and(eq(schema.socialOutbox.organizationId, orgA.id), eq(schema.socialOutbox.status, "pending"))));
    assert.ok(pending.length > 0 && pending.every((p) => p.lastError), "kept pending with the error");
    fb.state.down = false;
    const later = new Date(at.getTime() + 2 * 60 * 60_000);
    await A(() => publisher.publishDue(deps, later));
    [row] = (await dispatchesOf(12)).filter((d) => d.id === dispatch.id);
    assert.equal(row.status, "published");
    const drained = await A(() => outbox.flushOutbox(deps.baserow, later));
    assert.equal(drained.failed, 0);
    const left = await A(() => db.select().from(schema.socialOutbox).where(and(eq(schema.socialOutbox.organizationId, orgA.id), eq(schema.socialOutbox.status, "pending"))));
    assert.equal(left.length, 0, "every update reached Baserow after the outage");
    assert.equal(fb.content.get(12)!["Approval Status"], 9001);
  });

  await check("webhook events are stored once and duplicates are ignored", async () => {
    const [row] = (await dispatchesOf(10)).filter((d) => d.platform === "twitter");
    const event = { id: `evt_${token}`, event: "post.published", post: { id: row.zernioPostId, status: "published", platforms: [{ platform: "twitter", accountId: "z_x_1", status: "published", platformPostId: "pp_from_webhook", platformPostUrl: "https://x.example.com/1" }] } };
    assert.equal(await A(() => publisher.recordWebhookEvent(event, null, null)), true);
    assert.equal(await A(() => publisher.recordWebhookEvent(event, null, null)), false, "duplicate ignored");
    await A(() => publisher.processWebhookEvents(NOW));
    const stored = await A(() => db.select().from(schema.socialWebhookEvents).where(eq(schema.socialWebhookEvents.organizationId, orgA.id)));
    assert.equal(stored.length, 1);
    assert.equal(stored[0].status, "processed");
    const [after] = (await dispatchesOf(10)).filter((d) => d.id === row.id);
    assert.equal(after.platformPostId, row.platformPostId, "already published: the event changed nothing");
    assert.equal(await A(() => publisher.processWebhookEvents(NOW)), 0, "a processed event is not handled twice");
  });

  await check("analytics snapshots persist; unavailable metrics are null and listed, never 0", async () => {
    const result = await A(() => publisher.refreshAnalytics(deps, { force: true }, testTime(2580)));
    assert.ok(result.stored >= 6, JSON.stringify(result));
    const snaps = await A(() => db.select().from(schema.socialAnalyticsSnapshots).where(eq(schema.socialAnalyticsSnapshots.organizationId, orgA.id)));
    const gbp = snaps.find((s) => s.platform === "googlebusiness")!;
    assert.equal(gbp.unavailable.length, 8);
    assert.ok(Object.values(gbp.metrics).every((v) => v === null));
    const x = snaps.find((s) => s.platform === "twitter")!;
    assert.equal(x.metrics.likes, 40);
    assert.equal(x.metrics.reach, null);
    assert.deepEqual([...x.unavailable].sort(), ["reach", "saves"]);
    assert.ok(x.raw && x.zernioPostId && x.dispatchId && x.socialAccountId);
  });

  await check("another organization sees, changes and counts nothing of the first", async () => {
    const [anyDispatch] = await dispatchesOf(10);
    assert.equal(await B(() => settings.zernioCredentials()), null);
    assert.equal(await B(() => settings.baserowClient()), null);
    assert.deepEqual(await B(() => accounts.listAccounts()), []);
    await rejects(B(() => posts.getDispatch(anyDispatch.id)), /not found/i);
    await rejects(B(() => posts.cancelDispatch(anyDispatch.id)), /can be cancelled/);
    await rejects(B(() => publisher.publishDispatch(deps, anyDispatch.id, "retry", NOW)), /not found/i);
    const aAccount = (await A(() => accounts.listAccounts()))[0].id;
    await rejects(B(() => accounts.testAccount(aAccount, fz.fetch)), /not found/i);
    await rejects(B(() => posts.listPosts(deps.baserow, NOW)), /Choose the Baserow content table/);
    const counts = await B(async () => ({
      reviews: (await db.select().from(schema.socialReviews).where(eq(schema.socialReviews.organizationId, orgB.id))).length,
      events: (await db.select().from(schema.socialWebhookEvents).where(eq(schema.socialWebhookEvents.organizationId, orgB.id))).length,
    }));
    assert.deepEqual(counts, { reviews: 0, events: 0 });
    const [still] = await dispatchesOf(10);
    assert.equal(still.status, "published", "B's attempts changed nothing");
  });

  await check("disconnecting an account cancels its pending dispatches", async () => {
    const igId = await accountId("z_ig_1");
    const view = await A(() => posts.reviewPost(deps.baserow, actor, 12, { action: "approve", accountIds: [igId] }, NOW));
    assert.equal(view.dispatches.find((d) => d.platform === "instagram")!.status, "scheduled");
    await A(() => accounts.disconnectAccount(igId, fz.fetch));
    const [row] = (await dispatchesOf(12)).filter((d) => d.platform === "instagram");
    assert.equal(row.status, "cancelled");
  });

  console.log(`\n${passed} checks passed.`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  const orgIds = [orgA.id, orgB.id];
  await db.delete(schema.socialAnalyticsSnapshots).where(inArray(schema.socialAnalyticsSnapshots.organizationId, orgIds));
  await db.delete(schema.socialWebhookEvents).where(inArray(schema.socialWebhookEvents.organizationId, orgIds));
  await db.delete(schema.socialOutbox).where(inArray(schema.socialOutbox.organizationId, orgIds));
  await db.delete(schema.socialDispatches).where(inArray(schema.socialDispatches.organizationId, orgIds));
  await db.delete(schema.socialReviews).where(inArray(schema.socialReviews.organizationId, orgIds));
  await db.delete(schema.socialAccounts).where(inArray(schema.socialAccounts.organizationId, orgIds));
  await db.delete(schema.socialSettings).where(inArray(schema.socialSettings.organizationId, orgIds));
  await db.delete(gridProviders).where(inArray(gridProviders.organizationId, orgIds));
  await db.delete(organizations).where(inArray(organizations.id, orgIds));
  process.exit(process.exitCode ?? 0);
}

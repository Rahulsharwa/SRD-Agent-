/**
 * Phase 6 (docs/baserow-cloud/plan.md §3.5, §6) end to end on a local
 * disposable database: queue fencing and send safety.
 *
 *  - every provider call is an outreach_send_attempts row written BEFORE the call;
 *  - a timeout leaves the send `uncertain`, holds the (lead, step) claim and is
 *    never sent again by the tick;
 *  - a completion that lost its lease (lease_version moved) does not settle the
 *    send or move the lead;
 *  - Emailit reconcile: a provider record settles it; inside the window a
 *    still-permitted send is replayed with the frozen payload and the SAME
 *    idempotency key; after the window, or with another key, a person decides;
 *  - a person's decision (sent / not sent) is fenced and audited;
 *  - the per-organization cap on sends per tick (tenant fairness);
 *  - another organization can neither list nor resolve the sends.
 *
 *   DATABASE_URL=…/agentsdr_phase1 DATABASE_SSL=disable \
 *     bun run --conditions=react-server scripts/e2e/send-safety.ts
 *
 * Needs scripts/create-send-attempts.ts. Gmail is an injected fake and Emailit's
 * API is a stubbed fetch: nothing leaves the machine. Removes everything it
 * made; refuses a non-local DATABASE_URL.
 */
import assert from "node:assert/strict";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}
for (const name of ["PAUSE_EMAIL_OUTBOUND", "PEOPLE_MIGRATION_MODE"]) process.env[name] = "false";

// Emailit's API, faked. Anything else is a live call and fails the test.
const emailitCalls: Array<{ method: string; path: string; idempotencyKey: string | null; body: Record<string, unknown> | null; key: string | null }> = [];
let emailitHistory: Array<{ id: string; meta: Record<string, unknown>; status: string }> = [];
let emailitSendBehaviour: "accept" | "timeout" = "accept";
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  if (!url.startsWith("https://api.emailit.com/v2/")) throw new Error(`Live network call attempted in a test: ${url.split("?")[0]}`);
  const headers = new Headers(init?.headers);
  const path = url.slice("https://api.emailit.com/v2/".length);
  const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null;
  emailitCalls.push({ method: init?.method ?? "GET", path, idempotencyKey: headers.get("idempotency-key"), body, key: headers.get("authorization") });
  if (path.startsWith("emails?")) return Response.json({ data: emailitHistory });
  if (path === "emails" && init?.method === "POST") {
    if (emailitSendBehaviour === "timeout") throw Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
    return Response.json({ id: `em_replay${emailitCalls.length}`, message_id: "<replay@e2e.test>", status: "accepted" });
  }
  return Response.json({ error: "not faked" }, { status: 404 });
}) as unknown as typeof fetch;

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

const ALWAYS = {
  timezone: "UTC",
  days: Object.fromEntries(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((day) => [day, { enabled: true, from: "00:00", to: "23:59" }])),
};
const SEQUENCE = [
  { stepNumber: 1, subject: "Hello {{firstName}}", body: "First email for {{firstName}}", waitDays: 0 },
  { stepNumber: 2, subject: "", body: "Follow-up for {{firstName}}", waitDays: 2 },
];
const MINUTE = 60_000;

async function main() {
  const { eq, sql } = await import("drizzle-orm");
  const { randomUUID } = await import("node:crypto");
  const { db } = await import("@/lib/db");
  const { organizations } = await import("@/lib/auth/schema");
  const { runInOrganization } = await import("@/lib/tenancy/scope");
  const { people } = await import("@/lib/leads/schema");
  const { channelSettings } = await import("@/lib/channels/schema");
  const { encryptIntegrationCredentials } = await import("@/lib/integrations/credentials");
  const { mailboxes, outreachCampaigns, outreachLeads, outreachEmails, outreachMailboxQueue, outreachSendAttempts } = await import("@/lib/outreach/schema");
  const { emailitConnections } = await import("@/lib/outreach/emailit/schema");
  const { sequenceApproval } = await import("@/lib/outreach/emailit/campaign");
  const { runSchedulerTick } = await import("@/lib/outreach/scheduler");
  const { reconcileEmailitCampaignSends } = await import("@/lib/outreach/emailit/worker");
  const { beginSendAttempt, SendFencedError } = await import("@/lib/outreach/sendAttempts.server");
  const { payloadHash, providerAccountId, SAFE_RETRY_WINDOW_MS } = await import("@/lib/outreach/sendAttempts");
  const { resolveSendReview, sendsNeedingReview } = await import("@/lib/outreach/sendReview.server");
  type SendEmail = typeof import("@/lib/outreach/gmail").sendEmail;

  const tag = Date.now().toString(36);
  const [orgA] = await db.insert(organizations).values({ name: `Send safety A ${tag}`, slug: `send-e2e-a-${tag}` }).returning();
  const [orgB] = await db.insert(organizations).values({ name: `Send safety B ${tag}`, slug: `send-e2e-b-${tag}` }).returning();
  const [orgC] = await db.insert(organizations).values({ name: `Send safety C ${tag}`, slug: `send-e2e-c-${tag}` }).returning();

  try {
    const inA = <T>(fn: () => Promise<T>) => runInOrganization(orgA.id, fn);
    const mailbox = async (org: string, name: string, extra: Partial<typeof mailboxes.$inferInsert> = {}) =>
      (await db.insert(mailboxes).values({ organizationId: org, emailAddress: `${name}-${tag}@send.test`, displayName: "Rep", status: "connected", dailySendLimit: 20, workingHours: ALWAYS as never, ...extra }).returning())[0];
    const campaign = async (org: string, name: string, extra: Partial<typeof outreachCampaigns.$inferInsert> = {}) =>
      (await db.insert(outreachCampaigns).values({ organizationId: org, name: `${name} ${tag}`, status: "active", sequence: SEQUENCE, ...extra }).returning())[0];
    const lead = async (org: string, campaignId: string, name: string, extra: Partial<typeof outreachLeads.$inferInsert> = {}) => {
      const [person] = await db.insert(people).values({ organizationId: org, email: `${name}-${tag}@send-safety.test`, firstName: name, fullName: name, source: "e2e" }).returning();
      return (await db.insert(outreachLeads).values({ personId: person.id, campaignId, sequenceStatus: "pending", ...extra }).returning())[0];
    };
    const queue = (mailboxId: string, leadId: string) => db.insert(outreachMailboxQueue).values({ mailboxId, leadId, position: 1 });
    const emailOf = async (leadId: string) => (await db.select().from(outreachEmails).where(eq(outreachEmails.leadId, leadId)))[0];
    const attemptsOf = async (emailId: string) => db.select().from(outreachSendAttempts).where(eq(outreachSendAttempts.emailId, emailId)).orderBy(outreachSendAttempts.attempt);
    const leadOf = async (id: string) => (await db.select().from(outreachLeads).where(eq(outreachLeads.id, id)))[0];
    const ok = (async () => ({ id: `gmail-${randomUUID()}`, messageId: `<${randomUUID()}@e2e.test>`, threadId: `thread-${randomUUID()}` })) as unknown as SendEmail;
    const tick = async (send: SendEmail) => {
      await db.update(mailboxes).set({ nextEmailTime: null }).where(sql`${mailboxes.organizationId} in (${orgA.id}, ${orgC.id})`);
      // Other organizations' leftovers on the disposable database go to a plain fake, not the check's sender.
      const ours = new Set((await db.select({ a: mailboxes.emailAddress }).from(mailboxes)
        .where(sql`${mailboxes.organizationId} in (${orgA.id}, ${orgC.id})`)).map((row) => row.a));
      const scoped = ((input: Parameters<SendEmail>[0]) => ours.has(input.from) ? send(input) : ok(input)) as SendEmail;
      return runSchedulerTick({ send: scoped, now: new Date() });
    };

    const gmail = await mailbox(orgA.id, "gmail");
    const cold = await campaign(orgA.id, "Cold");

    console.log("Attempts and fencing (Gmail, injected sender)");
    await check("the attempt row and frozen payload hash exist before the provider is called", async () => {
      const first = await lead(orgA.id, cold.id, "first");
      await queue(gmail.id, first.id);
      let seen: { attempts: number; outcome: string | null; hash: string | null; status: string; worker: string | null } | null = null;
      const send = (async (input: Parameters<SendEmail>[0]) => {
        const email = await emailOf(first.id);
        const attempts = await attemptsOf(email.id);
        seen = { attempts: attempts.length, outcome: attempts[0]?.outcome ?? null, hash: email.payloadHash, status: email.status, worker: attempts[0]?.worker ?? null };
        assert.equal(input.sendId, email.id);
        return ok(input);
      }) as SendEmail;
      await tick(send);
      assert.deepEqual({ ...seen!, worker: Boolean(seen!.worker) }, { attempts: 1, outcome: null, hash: (await emailOf(first.id)).payloadHash, status: "scheduled", worker: true });
      const email = await emailOf(first.id);
      assert.equal(email.status, "sent");
      assert.equal(email.recipient, `first-${tag}@send-safety.test`);
      const [attempt] = await attemptsOf(email.id);
      assert.equal(attempt.outcome, "accepted");
      assert.equal(attempt.idempotencyKey, email.id);
      assert.equal(attempt.payloadHash, email.payloadHash);
      assert.equal(attempt.providerAccountId, gmail.id);
      assert.ok(attempt.safeRetryUntil.getTime() - attempt.firstAttemptAt.getTime() === SAFE_RETRY_WINDOW_MS);
      assert.equal((await leadOf(first.id)).currentStep, 1);
    });

    const timedOut = await lead(orgA.id, cold.id, "timeout");
    await check("a timeout leaves the send uncertain: the claim holds and the lead does not move", async () => {
      await queue(gmail.id, timedOut.id);
      await tick((async () => { throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }); }) as unknown as SendEmail);
      const email = await emailOf(timedOut.id);
      assert.equal(email.status, "uncertain");
      const attempts = await attemptsOf(email.id);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].outcome, "uncertain");
      assert.equal((await leadOf(timedOut.id)).currentStep, 0);
    });
    await check("the tick never sends an uncertain step again, even if the lead is queued again", async () => {
      await queue(gmail.id, timedOut.id);
      let calls = 0;
      await tick((async (input: Parameters<SendEmail>[0]) => { calls += 1; return ok(input); }) as SendEmail);
      assert.equal(calls, 0);
      assert.equal((await emailOf(timedOut.id)).status, "uncertain");
      assert.equal((await attemptsOf((await emailOf(timedOut.id)).id)).length, 1);
    });
    await check("a completion that lost its lease does not settle the send or move the lead", async () => {
      const stale = await lead(orgA.id, cold.id, "stale");
      await queue(gmail.id, stale.id);
      await tick((async (input: Parameters<SendEmail>[0]) => {
        // Another worker takes the claim over while this call is in flight.
        await db.update(outreachEmails).set({ leaseVersion: sql`${outreachEmails.leaseVersion} + 1` }).where(eq(outreachEmails.id, input.sendId!));
        return ok(input);
      }) as SendEmail);
      const email = await emailOf(stale.id);
      assert.notEqual(email.status, "sent");
      assert.equal((await leadOf(stale.id)).currentStep, 0);
    });
    await check("a stale lease cannot even start an attempt", async () => {
      const email = await emailOf(timedOut.id);
      await assert.rejects(inA(() => beginSendAttempt({ emailId: email.id, leaseVersion: email.leaseVersion - 1, provider: "gmail", providerAccountId: gmail.id,
        payload: { from: "a@b.c", to: ["d@e.f"], subject: "s", text: "t" } })), SendFencedError);
    });

    console.log("Emailit reconcile (fetch stubbed)");
    const KEY = `test-key-${tag}`;
    const emailitBox = await mailbox(orgA.id, "emailit", { provider: "emailit" });
    await db.insert(emailitConnections).values({ mailboxId: emailitBox.id, name: "E2E", inboundDomain: `in-${tag}.send.test`,
      encryptedCredentials: encryptIntegrationCredentials({ apiKey: KEY }), apiVerified: true, sendingVerified: true, dnsVerified: true });
    const viaEmailit = await campaign(orgA.id, "Emailit", { emailitMailboxId: emailitBox.id });
    await db.update(outreachCampaigns).set({ emailitApproval: sequenceApproval(viaEmailit) }).where(eq(outreachCampaigns.id, viaEmailit.id));
    const account = providerAccountId("emailit", emailitBox.id, KEY);

    /** A send that went to Emailit `minutesAgo` and timed out, exactly as the scheduler leaves it. */
    const uncertainEmailitSend = async (name: string, minutesAgo: number, accountId = account) => {
      const address = `${name}-${tag}@send-safety.test`;
      const enrolled = await lead(orgA.id, viaEmailit.id, name, { emailitRoute: randomUUID(), mailboxId: emailitBox.id,
        emailitConsent: { email: address, evidence: "e2e", recordedAt: new Date().toISOString(), actorId: "e2e" } });
      const at = new Date(Date.now() - minutesAgo * MINUTE);
      const frozen = { subject: `Hello ${name}`, body: `First email for ${name}`, bodyHtml: `<p>First email for ${name}</p>` };
      const hash = payloadHash({ from: emailitBox.emailAddress, to: [address], subject: frozen.subject, text: frozen.body, html: frozen.bodyHtml, inReplyTo: null, references: null, threadId: null });
      const [email] = await db.insert(outreachEmails).values({ leadId: enrolled.id, stepNumber: 1, mailboxId: emailitBox.id, status: "uncertain", recipient: address,
        payloadHash: hash, createdAt: at, ...frozen }).returning();
      await db.insert(outreachSendAttempts).values({ organizationId: orgA.id, emailId: email.id, attempt: 1, kind: "send", provider: "emailit", providerAccountId: accountId,
        idempotencyKey: email.id, payloadHash: hash, recipient: address, firstAttemptAt: at, safeRetryUntil: new Date(at.getTime() + SAFE_RETRY_WINDOW_MS),
        startedAt: at, finishedAt: at, outcome: "uncertain", leaseVersion: email.leaseVersion, worker: "e2e" });
      return { lead: enrolled, email };
    };
    const reconcile = () => reconcileEmailitCampaignSends();

    await check("a provider record carrying our send id settles it without a second send", async () => {
      const found = await uncertainEmailitSend("found", 5);
      emailitHistory = [{ id: "em_found1", meta: { agentsdr_campaign_send_id: found.email.id }, status: "accepted" }];
      emailitCalls.length = 0;
      await reconcile();
      emailitHistory = [];
      assert.equal(emailitCalls.filter((call) => call.method === "POST").length, 0);
      const email = await emailOf(found.lead.id);
      assert.equal(email.status, "sent");
      assert.equal(email.emailitMessageId, "em_found1");
      assert.equal((await leadOf(found.lead.id)).currentStep, 1);
    });
    await check("inside the window, still permitted, same key: replayed once with the frozen payload and the same idempotency key", async () => {
      const replay = await uncertainEmailitSend("replay", 10);
      emailitCalls.length = 0;
      await reconcile();
      const posts = emailitCalls.filter((call) => call.method === "POST");
      assert.equal(posts.length, 1);
      assert.equal(posts[0].idempotencyKey, replay.email.id);
      assert.equal(posts[0].key, `Bearer ${KEY}`);
      assert.deepEqual([posts[0].body?.to].flat(), [`replay-${tag}@send-safety.test`]);
      assert.equal(posts[0].body?.subject, "Hello replay");
      assert.equal(posts[0].body?.text, "First email for replay");
      assert.deepEqual(posts[0].body?.meta, { agentsdr_campaign_send_id: replay.email.id });
      const email = await emailOf(replay.lead.id);
      assert.equal(email.status, "sent");
      const attempts = await attemptsOf(email.id);
      assert.deepEqual(attempts.map((a) => [a.attempt, a.kind, a.outcome]), [[1, "send", "uncertain"], [2, "replay", "accepted"]]);
      assert.equal(attempts[1].firstAttemptAt.getTime(), attempts[0].firstAttemptAt.getTime(), "the window runs from the first attempt");
      assert.equal(attempts[1].idempotencyKey, replay.email.id);
      assert.equal((await leadOf(replay.lead.id)).currentStep, 1);
    });
    await check("plan §12 #29: the person's email changed after the timeout: nothing goes to either address, a person decides on the frozen send", async () => {
      const moved = await uncertainEmailitSend("moved", 10);
      await db.update(people).set({ email: `moved-changed-${tag}@send-safety.test` }).where(eq(people.id, moved.lead.personId!));
      emailitCalls.length = 0;
      await reconcile();
      assert.equal(emailitCalls.filter((call) => call.method === "POST").length, 0, "no replay to the old address, no send to the new one");
      const email = await emailOf(moved.lead.id);
      assert.equal(email.status, "manual_review");
      assert.equal(email.recipient, `moved-${tag}@send-safety.test`, "the frozen recipient is kept");
      assert.equal((await leadOf(moved.lead.id)).currentStep, 0, "the lead does not move on a send nobody can confirm");
    });
    await check("a replay that times out again stays uncertain and is not sent a third time in the same pass", async () => {
      const again = await uncertainEmailitSend("again", 10);
      emailitSendBehaviour = "timeout";
      emailitCalls.length = 0;
      await reconcile();
      emailitSendBehaviour = "accept";
      assert.equal(emailitCalls.filter((call) => call.method === "POST").length, 1);
      assert.equal((await emailOf(again.lead.id)).status, "uncertain");
      assert.deepEqual((await attemptsOf(again.email.id)).map((a) => a.outcome), ["uncertain", "uncertain"]);
    });
    await check("after the window, or through another key, or once the lead is stopped: a person decides, nothing is sent", async () => {
      const late = await uncertainEmailitSend("late", 24 * 60 + 5);
      const otherKey = await uncertainEmailitSend("otherkey", 10, `${emailitBox.id}:0000000000000000`);
      const stopped = await uncertainEmailitSend("stopped", 10);
      await db.update(outreachLeads).set({ sequenceStatus: "reply_received" }).where(eq(outreachLeads.id, stopped.lead.id));
      emailitCalls.length = 0;
      await reconcile();
      // The earlier timed-out send is replayed on this pass (still in its window); none of these three is.
      const theirs = new Set([late, otherKey, stopped].map((item) => item.email.id));
      assert.equal(emailitCalls.filter((call) => call.method === "POST" && theirs.has(String((call.body?.meta as Record<string, unknown>)?.agentsdr_campaign_send_id))).length, 0);
      for (const item of [late, otherKey, stopped]) assert.equal((await emailOf(item.lead.id)).status, "manual_review");
    });

    console.log("A person decides");
    await check("held sends are listed for their organization only", async () => {
      const mine = await inA(() => sendsNeedingReview());
      assert.equal(mine.length, 4, "the three held by the window checks and the #29 send");
      assert.equal((await runInOrganization(orgB.id, () => sendsNeedingReview())).length, 0);
    });
    await check("another organization cannot resolve them", async () => {
      const [held] = await inA(() => sendsNeedingReview());
      await assert.rejects(runInOrganization(orgB.id, () => resolveSendReview(held.id, "sent", "intruder")), /not found/);
      assert.equal((await db.select({ s: outreachEmails.status }).from(outreachEmails).where(eq(outreachEmails.id, held.id)))[0].s, "manual_review");
    });
    await check("'it was sent' settles the send, moves the lead and is audited; a second decision is refused", async () => {
      const held = (await inA(() => sendsNeedingReview())).find((row) => row.recipient?.startsWith("late-"))!;
      await inA(() => resolveSendReview(held.id, "sent", "tester"));
      const [email] = await db.select().from(outreachEmails).where(eq(outreachEmails.id, held.id));
      assert.equal(email.status, "sent");
      assert.equal((await leadOf(held.leadId)).currentStep, 1);
      const audit = await db.execute<{ n: number }>(sql`select count(*)::int as n from audit_events where organization_id = ${orgA.id}
        and action = 'outreach.send_reviewed' and target_id = ${held.id}`);
      assert.equal(audit[0].n, 1);
      await assert.rejects(inA(() => resolveSendReview(held.id, "not_sent", "tester")), /not waiting/);
    });
    await check("'it was not sent' fails the claim with one more try allowed and a new lease", async () => {
      const held = (await inA(() => sendsNeedingReview())).find((row) => row.recipient?.startsWith("otherkey-"))!;
      const [before] = await db.select().from(outreachEmails).where(eq(outreachEmails.id, held.id));
      await db.update(outreachEmails).set({ attempts: 3 }).where(eq(outreachEmails.id, held.id));
      await inA(() => resolveSendReview(held.id, "not_sent", "tester"));
      const [after] = await db.select().from(outreachEmails).where(eq(outreachEmails.id, held.id));
      assert.equal(after.status, "failed");
      assert.equal(after.attempts, 2);
      assert.equal(after.leaseVersion, before.leaseVersion + 1);
      assert.equal((await leadOf(held.leadId)).currentStep, 0);
    });

    console.log("Tenant fairness");
    await check("an organization sends at most its sendsPerTick in one tick; the rest wait for the next", async () => {
      await db.insert(channelSettings).values({ organizationId: orgC.id, channel: "email", values: { sendsPerTick: 2 } });
      const sentFrom: string[] = [];
      const boxes: Array<{ emailAddress: string }> = [];
      for (let i = 0; i < 4; i++) {
        const box = await mailbox(orgC.id, `fair${i}`);
        const c = await campaign(orgC.id, `Fair ${i}`);
        const enrolled = await lead(orgC.id, c.id, `fair${i}`);
        await queue(box.id, enrolled.id);
        boxes.push(box);
      }
      const record = (async (input: Parameters<SendEmail>[0]) => { sentFrom.push(input.from); return ok(input); }) as SendEmail;
      const mine = () => sentFrom.filter((from) => boxes.some((box) => box.emailAddress === from)).length;
      await tick(record);
      assert.equal(mine(), 2);
      await tick(record);
      assert.equal(mine(), 4);
    });
  } finally {
    await cleanup([orgA.id, orgB.id, orgC.id]);
  }
  console.log(`\n${passed} checks passed`);
  process.exit(0);
}

/** Triggers off for cleanup (append-only tables), as the other e2e scripts do — local disposable databases only. */
async function cleanup(orgIds: string[]) {
  const { sql } = await import("drizzle-orm");
  const { db } = await import("@/lib/db");
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    for (const org of orgIds) {
      const leads = sql`(select l.id from outreach_leads l join outreach_campaigns c on c.id = l.campaign_id where c.organization_id = ${org})`;
      await tx.execute(sql`delete from outreach_send_attempts where organization_id = ${org}`);
      await tx.execute(sql`delete from outreach_emails where lead_id in ${leads}`);
      await tx.execute(sql`delete from outreach_mailbox_queue where lead_id in ${leads}`);
      await tx.execute(sql`delete from outreach_leads where campaign_id in (select id from outreach_campaigns where organization_id = ${org})`);
      await tx.execute(sql`delete from outreach_campaigns where organization_id = ${org}`);
      await tx.execute(sql`delete from outreach_emailit_connections where mailbox_id in (select id from outreach_mailboxes where organization_id = ${org})`);
      for (const table of ["inbox_messages", "inbox_contacts", "outreach_mailboxes", "channel_settings", "lead_duplicate_reviews", "lead_identities", "discovery_identity_keys", "audit_events", "crm_events"]) {
        const exists = await tx.execute<{ ok: boolean }>(sql`select exists (select 1 from information_schema.columns where table_name = ${table} and column_name = 'organization_id') as ok`);
        if (exists[0]?.ok) await tx.execute(sql`delete from ${sql.identifier(table)} where organization_id = ${org}`);
      }
      await tx.execute(sql`delete from people where organization_id = ${org}`);
      await tx.execute(sql`delete from organizations where id = ${org}`);
    }
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

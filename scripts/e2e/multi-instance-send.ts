/**
 * Two app instances, one database: no email is sent twice and none is lost
 * (docs/deploy-oci.md, a second application VM behind the load balancer).
 *
 * Each instance is a separate process (scripts/e2e/multi-instance-worker.ts)
 * with its own module state, running the real send tick, so the only thing
 * they share is the database: exactly the claims that must hold (the
 * mailbox's turn by compare-and-set, queue rows with SKIP LOCKED, the unique
 * (lead, step) claim and its lease). The provider is an injected fake that
 * records every call in a ledger file.
 *
 *  1. Rounds of two instances ticking at once over 12 mailboxes and 36 leads:
 *     every provider call is a distinct email, each mailbox sends at most once
 *     per round, and every lead ends on step 1 with exactly one attempt.
 *  2. SIGTERM to one instance mid-run (as `docker stop` during a deploy): it
 *     stops taking work, finishes the send in flight and exits 143; the other
 *     instance sends the rest; still nothing twice and nothing lost.
 *
 *   DATABASE_URL=postgres://…@localhost:…/disposable DATABASE_SSL=disable \
 *     bun run --conditions=react-server scripts/e2e/multi-instance-send.ts
 *
 * Refuses a non-local DATABASE_URL; removes everything it made.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}
process.env.PAUSE_EMAIL_OUTBOUND = "false";

const WORKER = join(import.meta.dir, "multi-instance-worker.ts");
const MAILBOXES = 12;
const LEADS_PER_MAILBOX = 3;
const ALWAYS = {
  timezone: "UTC",
  days: Object.fromEntries(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((day) => [day, { enabled: true, from: "00:00", to: "23:59" }])),
};
const SEQUENCE = [
  { stepNumber: 1, subject: "Hello {{firstName}}", body: "First email for {{firstName}}", waitDays: 0 },
  { stepNumber: 2, subject: "", body: "Follow-up for {{firstName}}", waitDays: 2 },
];

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

type Ledger = Array<{ sendId: string; to: string; pid: number }>;
const readLedger = (file: string): Ledger => readFileSync(file, "utf8").split("\n").filter(Boolean)
  .map((line) => { const [sendId, to, pid] = line.split("\t"); return { sendId, to, pid: Number(pid) }; });

function spawnWorker(mode: "tick" | "loop", ledger: string, extra: Record<string, string> = {}) {
  return Bun.spawn(["bun", "run", "--conditions=react-server", WORKER], {
    env: { ...process.env, MULTI_MODE: mode, MULTI_LEDGER: ledger, ...extra },
    stdout: "pipe",
    stderr: "inherit",
  });
}

async function main() {
  const { and, eq, inArray, sql } = await import("drizzle-orm");
  const { db } = await import("@/lib/db");
  const { organizations } = await import("@/lib/auth/schema");
  const { people } = await import("@/lib/leads/schema");
  const { channelSettings } = await import("@/lib/channels/schema");
  const { mailboxes, outreachCampaigns, outreachLeads, outreachEmails, outreachMailboxQueue, outreachSendAttempts } = await import("@/lib/outreach/schema");

  const tag = Date.now().toString(36);
  const dir = mkdtempSync(join(tmpdir(), "agentsdr-multi-"));
  const [org] = await db.insert(organizations).values({ name: `Multi-instance ${tag}`, slug: `multi-e2e-${tag}` }).returning();

  try {
    // Plenty of sends per tick for this organization, so the instances, not the fairness cap, decide who sends.
    await db.insert(channelSettings).values({ organizationId: org.id, channel: "email", values: { sendsPerTick: 200 } });
    const [campaign] = await db.insert(outreachCampaigns).values({ organizationId: org.id, name: `Multi ${tag}`, status: "active", sequence: SEQUENCE }).returning();

    const boxes: Array<typeof mailboxes.$inferSelect> = [];
    const leadIds: string[] = [];
    const enrol = async (box: typeof mailboxes.$inferSelect, name: string, position: number) => {
      const [person] = await db.insert(people).values({ organizationId: org.id, email: `${name}-${tag}@multi.test`, firstName: name, fullName: name, source: "e2e" }).returning();
      const [lead] = await db.insert(outreachLeads).values({ personId: person.id, campaignId: campaign.id, sequenceStatus: "pending" }).returning();
      await db.insert(outreachMailboxQueue).values({ mailboxId: box.id, leadId: lead.id, position });
      leadIds.push(lead.id);
    };
    for (let m = 0; m < MAILBOXES; m++) {
      const [box] = await db.insert(mailboxes).values({ organizationId: org.id, emailAddress: `box${m}-${tag}@send.test`, displayName: "Rep",
        status: "connected", dailySendLimit: 200, workingHours: ALWAYS as never }).returning();
      boxes.push(box);
      for (let i = 0; i < LEADS_PER_MAILBOX; i++) await enrol(box, `m${m}l${i}`, i + 1);
    }
    const boxIds = boxes.map((box) => box.id);
    /** The send gap elapsing (minutes in real life), applied between rounds while no instance runs. */
    const gapElapses = () => db.update(mailboxes).set({ nextEmailTime: null }).where(inArray(mailboxes.id, boxIds));
    const sentCount = async () => (await db.select({ n: sql<number>`count(*)::int` }).from(outreachEmails)
      .where(and(inArray(outreachEmails.leadId, leadIds), eq(outreachEmails.status, "sent"))))[0].n;

    const verify = async (ledgerFile: string, expectedSends: number) => {
      const ledger = readLedger(ledgerFile);
      const ids = ledger.map((row) => row.sendId);
      const duplicates = ids.filter((id, i) => ids.indexOf(id) !== i);
      assert.deepEqual(duplicates, [], "a provider call was made twice for the same email");
      assert.equal(ledger.length, expectedSends, "every due email was sent exactly once");
      const emails = await db.select().from(outreachEmails).where(inArray(outreachEmails.leadId, leadIds));
      assert.equal(emails.length, expectedSends);
      assert.ok(emails.every((email) => email.status === "sent"), `unsettled: ${emails.filter((e) => e.status !== "sent").map((e) => e.status).join(",")}`);
      const attempts = await db.select({ emailId: outreachSendAttempts.emailId, n: sql<number>`count(*)::int` }).from(outreachSendAttempts)
        .where(inArray(outreachSendAttempts.emailId, emails.map((email) => email.id))).groupBy(outreachSendAttempts.emailId);
      assert.ok(attempts.every((row) => row.n === 1), "an email had more than one provider attempt");
      return ledger;
    };

    console.log("Two instances ticking at once");
    const roundsLedger = join(dir, "rounds.ledger");
    writeFileSync(roundsLedger, "");
    await check("rounds of concurrent ticks: each mailbox sends at most once per round, and no email goes twice", async () => {
      for (let round = 1; round <= LEADS_PER_MAILBOX; round++) {
        const before = readLedger(roundsLedger).length;
        await gapElapses();
        const workers = [spawnWorker("tick", roundsLedger), spawnWorker("tick", roundsLedger)];
        const codes = await Promise.all(workers.map((worker) => worker.exited));
        assert.deepEqual(codes, [0, 0]);
        const thisRound = readLedger(roundsLedger).slice(before);
        assert.equal(thisRound.length, MAILBOXES, `round ${round}: one send per mailbox`);
        const senders = new Set(thisRound.map((row) => row.pid));
        if (round === 1) console.log(`      round 1 split across ${senders.size} instance(s)`);
      }
      await verify(roundsLedger, MAILBOXES * LEADS_PER_MAILBOX);
    });
    await check("every lead moved to step 1 exactly once, and the queue is empty", async () => {
      const leads = await db.select().from(outreachLeads).where(inArray(outreachLeads.id, leadIds));
      assert.ok(leads.every((lead) => lead.currentStep === 1));
      const queued = await db.select({ n: sql<number>`count(*)::int` }).from(outreachMailboxQueue).where(inArray(outreachMailboxQueue.leadId, leadIds));
      assert.equal(queued[0].n, 0);
      assert.equal(await sentCount(), MAILBOXES * LEADS_PER_MAILBOX);
    });

    console.log("SIGTERM to one instance mid-run");
    // A fresh batch: three more leads per mailbox, each a new person.
    const firstBatch = leadIds.length;
    for (const [m, box] of boxes.entries()) for (let i = 0; i < LEADS_PER_MAILBOX; i++) await enrol(box, `t${m}l${i}`, i + 1);
    const batch = leadIds.slice(firstBatch);
    const termLedger = join(dir, "term.ledger");
    writeFileSync(termLedger, "");
    await check("the stopped instance finishes its send in flight and exits 143; the other sends the rest; nothing twice, nothing lost", async () => {
      await gapElapses();
      // Slow sends, so the signal lands while a send is in flight.
      const doomed = spawnWorker("loop", termLedger, { MULTI_SEND_DELAY_MS: "600" });
      const survivor = spawnWorker("loop", termLedger, { MULTI_SEND_DELAY_MS: "40" });
      const reader = doomed.stdout.getReader();
      await reader.read(); // "ready"
      await new Promise((resolve) => setTimeout(resolve, 700));
      doomed.kill("SIGTERM");
      const code = await doomed.exited;
      assert.equal(code, 143, "the instance exits with the SIGTERM code after draining");
      // The survivor keeps going; let the gap elapse between its passes until the batch is done.
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        const done = (await db.select({ n: sql<number>`count(*)::int` }).from(outreachEmails)
          .where(and(inArray(outreachEmails.leadId, batch), eq(outreachEmails.status, "sent"))))[0].n;
        if (done === batch.length) break;
        await gapElapses();
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      survivor.kill("SIGTERM");
      await survivor.exited;
      const ledger = readLedger(termLedger);
      const ids = ledger.map((row) => row.sendId);
      assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), [], "a provider call was made twice for the same email");
      assert.equal(ledger.length, batch.length, "every email of the batch was sent exactly once");
      assert.ok(ledger.some((row) => row.pid === doomed.pid), "the stopped instance had a send in flight, and finished it");
      const emails = await db.select().from(outreachEmails).where(inArray(outreachEmails.leadId, batch));
      assert.equal(emails.length, batch.length);
      assert.ok(emails.every((email) => email.status === "sent"), `unsettled after shutdown: ${emails.filter((e) => e.status !== "sent").map((e) => e.status).join(",")}`);
    });
  } finally {
    await cleanup(org.id);
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\n${passed} checks passed`);
  process.exit(0);
}

/** Triggers off for cleanup (append-only tables), as the other e2e scripts do — local disposable databases only. */
async function cleanup(org: string) {
  const { sql } = await import("drizzle-orm");
  const { db } = await import("@/lib/db");
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    const leads = sql`(select l.id from outreach_leads l join outreach_campaigns c on c.id = l.campaign_id where c.organization_id = ${org})`;
    await tx.execute(sql`delete from outreach_send_attempts where organization_id = ${org}`);
    await tx.execute(sql`delete from outreach_emails where lead_id in ${leads}`);
    await tx.execute(sql`delete from outreach_mailbox_queue where lead_id in ${leads}`);
    await tx.execute(sql`delete from outreach_leads where campaign_id in (select id from outreach_campaigns where organization_id = ${org})`);
    await tx.execute(sql`delete from outreach_campaigns where organization_id = ${org}`);
    for (const table of ["inbox_messages", "inbox_contacts", "outreach_mailboxes", "channel_settings", "lead_duplicate_reviews", "lead_identities", "audit_events", "crm_events"]) {
      const exists = await tx.execute<{ ok: boolean }>(sql`select exists (select 1 from information_schema.columns where table_name = ${table} and column_name = 'organization_id') as ok`);
      if (exists[0]?.ok) await tx.execute(sql`delete from ${sql.identifier(table)} where organization_id = ${org}`);
    }
    await tx.execute(sql`delete from people where organization_id = ${org}`);
    await tx.execute(sql`delete from organizations where id = ${org}`);
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

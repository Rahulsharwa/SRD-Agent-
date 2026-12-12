/**
 * Recovery & offboarding (Phase 12, docs/baserow-cloud/plan.md §8 and §3.9)
 * end to end on a local disposable database. Gmail is an injected lister,
 * Emailit a stubbed fetch, Baserow the fake; anything else that tries the
 * network throws, so nothing reaches a live service.
 *
 *   bun run --conditions=react-server scripts/e2e/recovery-offboarding.ts
 *
 * Covers: a recovery hold pauses the loops and refuses every send at the
 * provider boundary; the recovery run (dry run first) records campaign mail
 * the restore lost without sending it again, settles a known claim, holds an
 * ambiguous address for a person, re-applies an Emailit bounce, and reads
 * Suppressions and Do Not Contact back from Baserow; running it twice changes
 * nothing more. Then an organization's deletion: requesting it closes the
 * organization (API keys, outbound); it waits for claimed work; a failure part
 * way resumes where it stopped; every step runs in order; the Baserow
 * workspace is deleted only because it was authorized; credentials are
 * revoked; every row is gone and its only-member users with it; a user who is
 * also in another organization stays; the evidence holds no personal data;
 * the ledger replays the deletion on a "restored" organization; organization
 * B is untouched throughout.
 *
 * Needs scripts/create-recovery-offboarding-tables.ts and the Phase 1–11
 * tables. Refuses a non-local DATABASE_URL.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeBaserow, type Row } from "./fakeBaserow";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}
process.env.BETTER_AUTH_URL = "https://agentsdr.example.test";
const ledgerDir = mkdtempSync(join(tmpdir(), "agentsdr-ledger-"));
process.env.TENANT_DELETION_LEDGER = join(ledgerDir, "deletions.jsonl");

const EMAILIT = "https://api.emailit.com/v2/";
let emailitOutbound: Record<string, Array<{ id: string; meta: Record<string, unknown>; status: string; created_at: string }>> = {};
const emailitCalls: string[] = [];
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  if (!url.startsWith(EMAILIT)) throw new Error(`Live network call attempted in a test: ${url.split("?")[0]}`);
  const path = url.slice(EMAILIT.length);
  emailitCalls.push(`${init?.method ?? "GET"} ${path.split("?")[0]}`);
  if ((init?.method ?? "GET") !== "GET") throw new Error(`The recovery run tried to send through Emailit: ${path}`);
  const query = new URLSearchParams(path.split("?")[1] ?? "");
  if (path.startsWith("emails?") && query.get("type") === "inbound") return Response.json({ data: [] });
  if (path.startsWith("emails?")) return Response.json({ data: emailitOutbound[query.get("search") ?? ""] ?? [] });
  return Response.json({ error: "not faked" }, { status: 404 });
}) as unknown as typeof fetch;

const CLOUD = "https://api.baserow.io";
const PASSWORD = "Recovery-Pass-word-321!";
const EMAIL = "recovery@example.com";
const ALWAYS = { timezone: "UTC", days: Object.fromEntries(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((d) => [d, { enabled: true, from: "00:00", to: "23:59" }])) };
const SEQUENCE = [
  { stepNumber: 1, subject: "Hello {{firstName}}", body: "First email for {{firstName}}", waitDays: 0 },
  { stepNumber: 2, subject: "", body: "Follow-up for {{firstName}}", waitDays: 2 },
];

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
  const { and, eq, inArray, sql } = await import("drizzle-orm");
  const { randomUUID } = await import("node:crypto");
  const { db } = await import("@/lib/db");
  const { organizations, users, members } = await import("@/lib/auth/schema");
  const { runInOrganization } = await import("@/lib/tenancy/scope");
  const { people } = await import("@/lib/leads/schema");
  const { encryptIntegrationCredentials } = await import("@/lib/integrations/credentials");
  const { gridProviders, gridProviderCredentials } = await import("@/lib/grid/schema");
  const { mailboxes, outreachCampaigns, outreachLeads, outreachEmails, suppressionList } = await import("@/lib/outreach/schema");
  const { emailitConnections } = await import("@/lib/outreach/emailit/schema");
  const { sequenceApproval } = await import("@/lib/outreach/emailit/campaign");
  const { crmPersonContactPolicies } = await import("@/lib/crm/schema");
  const { apiKeys } = await import("@/lib/publicApi/schema");
  const { createApiKey, organizationForApiKey } = await import("@/lib/publicApi/keys");
  const { BLUEPRINTS, fieldSpec } = await import("@/lib/baserow/blueprints");
  const { baserowWorkspaces } = await import("@/lib/baserow/schema");
  const conn = await import("@/lib/baserow/connections.server");
  const structure = await import("@/lib/baserow/structure.server");
  const controls = await import("@/lib/migration/controls");
  const hold = await import("@/lib/recovery/hold.server");
  const { recoveryHolds } = await import("@/lib/recovery/schema");
  const { runRecovery } = await import("@/lib/recovery/recover.server");
  const guard = await import("@/lib/outbound/guard.server");
  const { sendEmail } = await import("@/lib/outreach/gmail");
  const { EmailSendError } = await import("@/lib/outreach/sendErrors");
  const jobs = await import("@/lib/offboarding/jobs.server");
  const { tenantDeletionJobs, tenantDeletionResources } = await import("@/lib/offboarding/schema");
  const { DELETION_STEPS, stepIndex } = await import("@/lib/offboarding/steps");
  const { parseLedger, reapplyDeletions } = await import("@/lib/offboarding/ledger");
  const { deletionPlan, countWhere } = await import("@/lib/offboarding/postgres.server");

  /* ---------------------------------------------------------------- fake Baserow */
  const fb = fakeBaserow({ email: EMAIL, password: PASSWORD });
  const opts = { fetch: fb.fetch };
  const wsA = { id: fb.id(), name: "A Leads & CRM" };
  const wsC = { id: fb.id(), name: "C Leads & CRM" };
  fb.workspaces.push(wsA, wsC);
  const tableIds = new Map<string, number>();
  const databaseOf = new Map<number, number>();
  for (const ws of [wsA, wsC]) {
    const database = { id: fb.id(), name: "Leads CRM", workspaceId: ws.id };
    fb.databases.push(database);
    databaseOf.set(ws.id, database.id);
    for (const table of BLUEPRINTS.leads_crm.tables) {
      const t = { id: fb.id(), name: table.name, databaseId: database.id, rows: new Map<number, Row>() };
      fb.tables.push(t);
      tableIds.set(`${ws.id}:${table.name}`, t.id);
      fb.fields.push({ id: fb.id(), tableId: t.id, name: table.fields[0].name, type: fieldSpec(table.fields[0]).type as string, primary: true });
    }
    for (const table of BLUEPRINTS.leads_crm.tables) {
      for (const field of table.fields.slice(1)) fb.addField(tableIds.get(`${ws.id}:${table.name}`)!, fieldSpec(field, field.link ? tableIds.get(`${ws.id}:${field.link.table}`) : undefined));
    }
  }
  const fbTable = (ws: { id: number }, name: string) => fb.tables.find((t) => t.id === tableIds.get(`${ws.id}:${name}`))!;

  /* ---------------------------------------------------------------- organizations */
  const tag = crypto.randomUUID().slice(0, 8);
  const org = async (letter: string) => (await db.insert(organizations).values({ name: `Recovery E2E ${letter} ${tag}`, slug: `recovery-${letter.toLowerCase()}-${tag}` }).returning())[0];
  const orgA = await org("A");
  const orgB = await org("B");
  const orgC = await org("C");
  const orgD = await org("D");
  const all = [orgA, orgB, orgC, orgD];
  const A = <T>(fn: () => Promise<T>) => runInOrganization(orgA.id, fn);
  const C = <T>(fn: () => Promise<T>) => runInOrganization(orgC.id, fn);

  const mailbox = async (orgId: string, name: string, extra: Partial<typeof mailboxes.$inferInsert> = {}) =>
    (await db.insert(mailboxes).values({ organizationId: orgId, emailAddress: `${name}-${tag}@send.test`, displayName: "Rep", status: "connected", dailySendLimit: 20, workingHours: ALWAYS as never, ...extra }).returning())[0];
  const campaign = async (orgId: string, name: string, extra: Partial<typeof outreachCampaigns.$inferInsert> = {}) =>
    (await db.insert(outreachCampaigns).values({ organizationId: orgId, name: `${name} ${tag}`, status: "active", sequence: SEQUENCE, ...extra }).returning())[0];
  const person = async (orgId: string, name: string) =>
    (await db.insert(people).values({ organizationId: orgId, email: `${name}-${tag}@example.com`, firstName: name, fullName: `${name} Person`, source: "e2e" }).returning())[0];
  const enroll = async (personId: string, campaignId: string, extra: Partial<typeof outreachLeads.$inferInsert> = {}) =>
    (await db.insert(outreachLeads).values({ personId, campaignId, sequenceStatus: "pending", ...extra }).returning())[0];
  const leadOf = async (id: string) => (await db.select().from(outreachLeads).where(eq(outreachLeads.id, id)))[0];
  const emailsOf = (leadId: string) => db.select().from(outreachEmails).where(eq(outreachEmails.leadId, leadId));
  const connectGoogle = async (orgId: string) => {
    const [provider] = await db.insert(gridProviders).values({ organizationId: orgId, key: "platform-google", name: "google", enabled: true }).returning();
    await db.insert(gridProviderCredentials).values({ providerId: provider.id, encryptedPayload: encryptIntegrationCredentials({ serviceAccountJson: "{}", adminEmail: "admin@e2e.test" }) });
  };
  const baserow = async (orgId: string, ws: { id: number; name: string }) => runInOrganization(orgId, async () => {
    const connection = await conn.createBaserowConnection({ name: `Cloud ${ws.name}`, origin: CLOUD, authMethod: "password", email: EMAIL, password: PASSWORD, makeDefault: true }, "e2e", opts);
    await conn.assignBaserowWorkspace({ purpose: "leads_crm", connectionId: connection.id, baserowWorkspaceId: ws.id, databaseId: databaseOf.get(ws.id) });
    assert.equal((await structure.checkWorkspaceStructure("leads_crm", opts)).result?.status, "ok");
  });
  /** Row counts of everything organization B owns, through the deletion plan's own predicates. */
  const footprint = async (orgId: string) => {
    const plan = await deletionPlan();
    const out: Record<string, number> = {};
    for (const [table, predicate] of Object.entries(plan.direct)) {
      const n = await countWhere(table, predicate, [orgId, []]);
      if (n) out[table] = n;
    }
    return out;
  };

  const owner = (await db.insert(users).values({ name: "C Owner", email: `c-owner-${tag}@example.com`, emailVerified: true }).returning())[0];
  const shared = (await db.insert(users).values({ name: "Shared Member", email: `shared-${tag}@example.com`, emailVerified: true }).returning())[0];
  await db.insert(members).values([
    { organizationId: orgC.id, userId: owner.id, role: "owner" },
    { organizationId: orgC.id, userId: shared.id, role: "member" },
    { organizationId: orgB.id, userId: shared.id, role: "member" },
  ]);
  let footprintB: Record<string, number> = {};
  try {
    /* ============================================================ B: a bystander */
    await runInOrganization(orgB.id, async () => {
      const box = await mailbox(orgB.id, "b-gmail");
      const cmp = await campaign(orgB.id, "B cold");
      const p = await person(orgB.id, "bea");
      const lead = await enroll(p.id, cmp.id, { mailboxId: box.id });
      await db.insert(outreachEmails).values({ leadId: lead.id, mailboxId: box.id, stepNumber: 1, status: "sent", sentAt: new Date(), recipient: p.email });
      await createApiKey("B key", shared.id);
    });
    footprintB = await footprint(orgB.id);
    assert.ok(Object.keys(footprintB).length >= 5, "organization B has data to compare");

    /* ============================================================ the recovery hold */
    console.log("A recovery hold");
    const restorePoint = new Date(Date.now() - 60 * 60_000);
    let holdId = "";
    await check("placing it pauses every loop and refuses sends at the provider boundary, for every organization", async () => {
      const placed = await hold.placeRecoveryHold({ reason: "e2e restore", restorePoint, by: "e2e" });
      holdId = placed.id;
      assert.equal((await hold.placeRecoveryHold({ reason: "again", restorePoint, by: "e2e" })).id, holdId, "placing twice keeps one hold");
      assert.equal(await hold.recoveryHeld(), true);
      assert.equal(controls.isMigrationControlPaused("emailOutbound"), true, "the in-process loops read it");
      await assert.rejects(runInOrganization(orgB.id, () => guard.assertOutboundAllowed()), (e: unknown) => e instanceof guard.OutboundHeldError && e.reason === "recovery_hold");
      const error = await runInOrganization(orgB.id, () => sendEmail({ from: "x@send.test", to: ["y@example.com"], subject: "s", text: "t" } as never)).catch((e: unknown) => e);
      assert.ok(error instanceof EmailSendError, "Gmail send refused");
      assert.ok((error as { original?: unknown }).original instanceof guard.OutboundHeldError, "by the hold, before any network call");
    });

    /* ============================================================ the recovery run */
    console.log("The recovery run after a restore");
    const fx = await A(async () => {
      await connectGoogle(orgA.id);
      const gmail = await mailbox(orgA.id, "a-gmail");
      const cold = await campaign(orgA.id, "A cold");
      const warm = await campaign(orgA.id, "A warm");
      const lost = await enroll((await person(orgA.id, "lost")).id, cold.id, { mailboxId: gmail.id });
      const knownPerson = await person(orgA.id, "known");
      const known = await enroll(knownPerson.id, cold.id, { mailboxId: gmail.id });
      const [claim] = await db.insert(outreachEmails).values({ leadId: known.id, mailboxId: gmail.id, stepNumber: 1, status: "uncertain", recipient: knownPerson.email, createdAt: restorePoint }).returning();
      const twice = await person(orgA.id, "twice");
      const twiceCold = await enroll(twice.id, cold.id);
      const twiceWarm = await enroll(twice.id, warm.id);

      const emailitBox = await mailbox(orgA.id, "a-emailit", { provider: "emailit" });
      await db.insert(emailitConnections).values({ mailboxId: emailitBox.id, name: "E2E", inboundDomain: `in-${tag}.send.test`,
        encryptedCredentials: encryptIntegrationCredentials({ apiKey: `test-key-${tag}` }), apiVerified: true, sendingVerified: true, dnsVerified: true });
      const viaEmailit = await campaign(orgA.id, "A emailit", { emailitMailboxId: emailitBox.id });
      await db.update(outreachCampaigns).set({ emailitApproval: sequenceApproval(viaEmailit) }).where(eq(outreachCampaigns.id, viaEmailit.id));
      const emailitPerson = async (name: string) => {
        const p = await person(orgA.id, name);
        return { p, lead: await enroll(p.id, viaEmailit.id, { mailboxId: emailitBox.id, emailitRoute: randomUUID(),
          emailitConsent: { email: p.email!, evidence: "e2e", recordedAt: new Date().toISOString(), actorId: "e2e" } }) };
      };
      const eLost = await emailitPerson("elost");
      const eBounce = await emailitPerson("ebounce");
      const [bounced] = await db.insert(outreachEmails).values({ leadId: eBounce.lead.id, mailboxId: emailitBox.id, stepNumber: 1, status: "sent", sentAt: restorePoint,
        recipient: eBounce.p.email, emailitMessageId: `em_bounce-${tag}`, emailitStatus: "accepted" }).returning();

      const dncPerson = await person(orgA.id, "dnc");
      const supPerson = await person(orgA.id, "sup");
      return { gmail, cold, lost, known, claim, twice, twiceCold, twiceWarm, emailitBox, eLost, eBounce, bounced, dncPerson, supPerson, lostSendId: randomUUID() };
    });
    await baserow(orgA.id, wsA);
    const leadsA = fbTable(wsA, "Leads");
    const dncRowId = fb.id();
    leadsA.rows.set(dncRowId, { ...fb.blankRow(leadsA), id: dncRowId, "AgentSDR ID": fx.dncPerson.id, Email: fx.dncPerson.email, "Do Not Contact": true } as Row);
    const supRowId = fb.id();
    fbTable(wsA, "Suppressions").rows.set(supRowId, { ...fb.blankRow(fbTable(wsA, "Suppressions")), id: supRowId, Email: fx.supPerson.email,
      Scope: { id: 1, value: "Address" }, Reason: { id: 2, value: "Bounced" }, Status: { id: 3, value: "Active" } } as Row);
    const cleared = fb.id();
    fbTable(wsA, "Suppressions").rows.set(cleared, { ...fb.blankRow(fbTable(wsA, "Suppressions")), id: cleared, Email: `cleared-${tag}@example.com`,
      Scope: { id: 1, value: "Address" }, Reason: { id: 2, value: "Manual" }, Status: { id: 4, value: "Cleared" } } as Row);

    const sentAfter = new Date(restorePoint.getTime() + 10 * 60_000);
    const listGmailSent = (async (from: string) => from !== fx.gmail.emailAddress ? { messages: [], truncated: false } : {
      truncated: false,
      messages: [
        { id: `g-lost-${tag}`, threadId: "t-lost", messageId: "<lost@e2e.test>", sentAt: sentAfter, to: [`lost-${tag}@example.com`], subject: "Hello lost", sendId: fx.lostSendId },
        { id: `g-known-${tag}`, threadId: "t-known", messageId: "<known@e2e.test>", sentAt: sentAfter, to: [`known-${tag}@example.com`], subject: "Hello known", sendId: fx.claim.id },
        { id: `g-twice-${tag}`, threadId: "t-twice", messageId: "<twice@e2e.test>", sentAt: sentAfter, to: [`twice-${tag}@example.com`], subject: "Hello twice", sendId: randomUUID() },
        { id: `g-typed-${tag}`, threadId: "t-typed", messageId: "<typed@e2e.test>", sentAt: sentAfter, to: [`known-${tag}@example.com`], subject: "Re: hi", sendId: null },
      ],
    }) as never;
    emailitOutbound = {
      [fx.eLost.p.email!.toLowerCase()]: [{ id: `em_lost-${tag}`, meta: { agentsdr_campaign_send_id: randomUUID() }, status: "delivered", created_at: sentAfter.toISOString() }],
      [fx.eBounce.p.email!.toLowerCase()]: [{ id: `em_bounce-${tag}`, meta: { agentsdr_campaign_send_id: fx.bounced.id }, status: "bounced", created_at: restorePoint.toISOString() }],
    };
    const recover = (apply: boolean) => runRecovery({ since: restorePoint, apply, organizationIds: [orgA.id], deps: { listGmailSent, baserowFetch: fb.fetch } });

    await check("a dry run reports what it would do and writes nothing", async () => {
      const report = await recover(false);
      const a = report.organizations[0];
      assert.deepEqual(a.errors, []);
      assert.equal(report.blocking, 0);
      assert.equal(a.gmail.recorded, 1);
      assert.equal(a.gmail.settled, 1);
      assert.equal(a.gmail.heldForReview, 2);
      assert.equal(a.gmail.untagged, 1);
      assert.equal(a.emailit.recorded, 1);
      assert.equal(a.emailit.settled, 1);
      assert.equal(a.baserow.doNotContactAdded, 1);
      assert.equal(a.baserow.suppressionsAdded, 1, "the cleared one is not re-added");
      assert.equal((await emailsOf(fx.lost.id)).length, 0);
      assert.equal((await leadOf(fx.lost.id)).currentStep, 0);
      assert.equal((await db.select().from(outreachEmails).where(eq(outreachEmails.id, fx.claim.id)))[0].status, "uncertain");
    });
    await check("applied: lost Gmail mail is recorded as sent and the lead moves on, so the step is never sent again", async () => {
      const report = await recover(true);
      assert.equal(report.blocking, 0, JSON.stringify(report.organizations[0].errors));
      const [row] = await emailsOf(fx.lost.id);
      assert.equal(row.status, "sent");
      assert.equal(row.gmailMessageId, `g-lost-${tag}`);
      assert.equal(row.stepNumber, 1);
      assert.equal((await leadOf(fx.lost.id)).currentStep, 1);
      assert.ok(!emailitCalls.some((c) => !c.startsWith("GET")), "nothing was sent");
    });
    await check("a known uncertain claim is settled as sent", async () => {
      const [row] = await db.select().from(outreachEmails).where(eq(outreachEmails.id, fx.claim.id));
      assert.equal(row.status, "sent");
      assert.equal(row.gmailMessageId, `g-known-${tag}`);
      assert.equal((await leadOf(fx.known.id)).currentStep, 1);
    });
    await check("an address enrolled twice is held for a person on both, not guessed", async () => {
      for (const lead of [fx.twiceCold, fx.twiceWarm]) {
        const [row] = await emailsOf(lead.id);
        assert.equal(row.status, "manual_review");
        assert.equal((await leadOf(lead.id)).currentStep, 0);
      }
    });
    await check("Emailit: a lost send is recorded and settled; a bounce is re-applied as a suppression", async () => {
      const [row] = await emailsOf(fx.eLost.lead.id);
      assert.equal(row.status, "sent");
      assert.equal(row.emailitMessageId, `em_lost-${tag}`);
      assert.equal((await leadOf(fx.eLost.lead.id)).currentStep, 1);
      const blocked = await A(() => db.select().from(suppressionList).where(and(eq(suppressionList.organizationId, orgA.id), sql`lower(${suppressionList.email}) = ${fx.eBounce.p.email!.toLowerCase()}`)));
      assert.equal(blocked.length, 1);
    });
    await check("Baserow: Do Not Contact and an active suppression are read back; a cleared one is not", async () => {
      const [policy] = await db.select().from(crmPersonContactPolicies).where(eq(crmPersonContactPolicies.personId, fx.dncPerson.id));
      assert.equal(policy?.doNotContact, true);
      const emails = (await db.select({ email: suppressionList.email }).from(suppressionList).where(eq(suppressionList.organizationId, orgA.id))).map((r) => r.email.toLowerCase());
      assert.ok(emails.includes(fx.supPerson.email!.toLowerCase()));
      assert.ok(!emails.includes(`cleared-${tag}@example.com`));
    });
    await check("running it again changes nothing more", async () => {
      const before = await db.select({ id: outreachEmails.id, status: outreachEmails.status }).from(outreachEmails)
        .innerJoin(outreachLeads, eq(outreachLeads.id, outreachEmails.leadId)).innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
        .where(eq(outreachCampaigns.organizationId, orgA.id));
      const a = (await recover(true)).organizations[0];
      assert.equal(a.gmail.recorded, 0);
      assert.equal(a.baserow.doNotContactAdded + a.baserow.suppressionsAdded, 0);
      const after = await db.select({ id: outreachEmails.id, status: outreachEmails.status }).from(outreachEmails)
        .innerJoin(outreachLeads, eq(outreachLeads.id, outreachEmails.leadId)).innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
        .where(eq(outreachCampaigns.organizationId, orgA.id));
      assert.equal(after.length, before.length, "no new rows");
      assert.equal((await leadOf(fx.lost.id)).currentStep, 1, "the lead did not move twice");
    });
    await check("releasing the hold resumes sending", async () => {
      assert.equal(await hold.releaseRecoveryHold({ id: holdId, by: "e2e", report: { ok: true } }), true);
      await hold.openRecoveryHold({ force: true });
      assert.equal(await hold.recoveryHeld(), false);
      assert.equal(controls.isMigrationControlPaused("emailOutbound", {}), false);
      await runInOrganization(orgB.id, () => guard.assertOutboundAllowed());
      const [row] = await db.select().from(recoveryHolds).where(eq(recoveryHolds.id, holdId));
      assert.ok(row.releasedAt);
    });

    /* ============================================================ deleting organization C */
    console.log("Deleting an organization");
    const c = await C(async () => {
      await connectGoogle(orgC.id);
      const box = await mailbox(orgC.id, "c-gmail");
      const cmp = await campaign(orgC.id, "C cold");
      const p = await person(orgC.id, "cara");
      const lead = await enroll(p.id, cmp.id, { mailboxId: box.id });
      await db.insert(outreachEmails).values({ leadId: lead.id, mailboxId: box.id, stepNumber: 1, status: "sent", sentAt: new Date(), recipient: p.email });
      const { key } = await createApiKey("C key", owner.id);
      return { cmp, key, personEmail: p.email!, personName: p.fullName! };
    });
    await baserow(orgC.id, wsC);
    const cFootprint = await footprint(orgC.id);
    assert.ok(Object.keys(cFootprint).length >= 8, "organization C has data to delete");

    let jobId = "";
    await check("a wrong confirmation, or the operator's organization, is refused", async () => {
      await assert.rejects(jobs.requestOrganizationDeletion({ organizationId: orgC.id, requestedBy: owner.id, confirmName: "nope", deleteBaserowWorkspaces: true }), /exactly/);
      const operator = await (await import("@/lib/auth/context")).operatorOrganizationId();
      if (operator) {
        const [op] = await db.select().from(organizations).where(eq(organizations.id, operator));
        await assert.rejects(jobs.requestOrganizationDeletion({ organizationId: op.id, requestedBy: owner.id, confirmName: op.name, deleteBaserowWorkspaces: false }), /cannot be deleted/);
      }
    });
    await check("requesting it closes the organization at once: API keys, outbound sends", async () => {
      assert.ok(await organizationForApiKey(`Bearer ${c.key}`), "the key works before");
      const job = await jobs.requestOrganizationDeletion({ organizationId: orgC.id, requestedBy: owner.id, confirmName: orgC.name, deleteBaserowWorkspaces: true });
      jobId = job.id;
      await assert.rejects(jobs.requestOrganizationDeletion({ organizationId: orgC.id, requestedBy: owner.id, confirmName: orgC.name, deleteBaserowWorkspaces: true }), /already/);
      assert.equal(await organizationForApiKey(`Bearer ${c.key}`), null);
      await assert.rejects(C(() => guard.assertOutboundAllowed()), (e: unknown) => e instanceof guard.OutboundHeldError && e.reason === "organization_deleting");
      await runInOrganization(orgB.id, () => guard.assertOutboundAllowed());
    });

    // Claimed work in flight: an import chunk leased by a worker.
    const [run] = await db.execute<{ id: string }>(sql`insert into import_runs (organization_id, source, destination, mapping, status, created_at) values (${orgC.id}, 'csv', 'campaign', '{}'::jsonb, 'running', now()) returning id`);
    await db.execute(sql`insert into import_chunks (organization_id, run_id, chunk_number, start_row, end_row, rows, status, lease_holder, lease_until)
      values (${orgC.id}, ${run.id}, 1, 0, 1, '[]'::jsonb, 'running', 'worker-x', now() + interval '1 hour')`);
    const jobRow = async () => (await db.select().from(tenantDeletionJobs).where(eq(tenantDeletionJobs.id, jobId)))[0];

    await check("it stops execution and cancels queued work, then waits for claimed work instead of racing it", async () => {
      const job = await jobs.runDeletionJob(jobId, { baserowFetch: fb.fetch });
      assert.equal(job?.status, "running");
      assert.equal(job?.step, stepIndex("fence_workers"));
      assert.match(job?.error ?? "", /Waiting: 1 item/);
      const [cmp] = await db.select().from(outreachCampaigns).where(eq(outreachCampaigns.id, c.cmp.id));
      assert.equal(cmp.status, "paused");
      const [ws] = await db.select().from(baserowWorkspaces).where(eq(baserowWorkspaces.organizationId, orgC.id));
      assert.equal(ws.syncEnabled, false);
      const [r] = await db.execute<{ status: string }>(sql`select status from import_runs where id = ${run.id}`);
      assert.equal(r.status, "cancelled");
    });

    await db.execute(sql`update import_chunks set lease_until = now() - interval '1 second', status = 'failed' where run_id = ${run.id}`);
    let failNextWorkspaceDelete = true;
    const flaky = (async (input: unknown, init?: RequestInit) => {
      if (failNextWorkspaceDelete && init?.method === "DELETE" && /\/api\/workspaces\/\d+\/$/.test(String(input))) {
        failNextWorkspaceDelete = false;
        return new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "content-type": "application/json" } });
      }
      return fb.fetch(input as never, init as never);
    }) as typeof fb.fetch;

    await check("a failure part way is kept and the next run resumes at the same step", async () => {
      const job = await jobs.runDeletionJob(jobId, { baserowFetch: flaky });
      assert.equal(job?.status, "running");
      assert.equal(job?.step, stepIndex("external"));
      assert.equal(job?.attempts, 1);
      assert.match(job?.error ?? "", /could not be removed/);
      assert.ok(fb.workspaces.some((w) => w.id === wsC.id), "nothing deleted yet");
      assert.equal(await jobs.cancelOrganizationDeletion(jobId, "e2e"), false, "too late to cancel once outside deletion began");
    });
    await check("it finishes every step in order", async () => {
      const job = await jobs.runDeletionJob(jobId, { baserowFetch: flaky });
      assert.equal(job?.status, "completed", job?.error ?? "");
      assert.equal(job?.step, DELETION_STEPS.length);
      const stamps = DELETION_STEPS.map((s) => Date.parse(String(job!.evidence[`${s.key}At`])));
      assert.ok(stamps.every(Number.isFinite), "every step stamped");
      assert.deepEqual([...stamps].sort((x, y) => x - y), stamps, "in order");
    });
    await check("the authorized Baserow workspace is deleted and verified; organization A's is untouched", async () => {
      assert.ok(!fb.workspaces.some((w) => w.id === wsC.id));
      assert.ok(fb.workspaces.some((w) => w.id === wsA.id));
      const resources = await db.select().from(tenantDeletionResources).where(eq(tenantDeletionResources.jobId, jobId));
      const ws = resources.find((r) => r.kind === "baserow_workspace")!;
      assert.equal(ws.action, "delete");
      assert.equal(ws.status, "done");
      assert.ok(ws.verifiedAt);
    });
    await check("credentials are revoked and every row is gone, with the users only it had", async () => {
      const job = await jobRow();
      const evidence = job.evidence as Record<string, Record<string, number>>;
      assert.ok(evidence.revoke_credentials.providerSecretsDeleted >= 1);
      assert.equal(evidence.revoke_credentials.apiKeysRevoked, 1);
      assert.deepEqual(await footprint(orgC.id), {});
      assert.equal((await db.select().from(organizations).where(eq(organizations.id, orgC.id))).length, 0);
      assert.equal((await db.select().from(apiKeys).where(eq(apiKeys.organizationId, orgC.id))).length, 0);
      assert.equal((await db.select().from(users).where(eq(users.id, owner.id))).length, 0, "the owner was only in C");
      assert.equal((await db.select().from(users).where(eq(users.id, shared.id))).length, 1, "the shared member stays");
      assert.equal(evidence.delete_postgres.usersRemoved, 1);
    });
    await check("the evidence and ledger hold ids and counts, no personal data", async () => {
      const job = await jobRow();
      const text = JSON.stringify(job.evidence) + readFileSync(process.env.TENANT_DELETION_LEDGER!, "utf8");
      for (const secret of [c.personEmail, c.personName, owner.email, owner.name, EMAIL, PASSWORD, c.key]) assert.ok(!text.includes(secret), `evidence leaks ${secret.slice(0, 3)}…`);
      const { entries } = parseLedger(readFileSync(process.env.TENANT_DELETION_LEDGER!, "utf8"));
      assert.deepEqual(entries.map((e) => e.organizationId), [orgC.id]);
    });
    await check("organization B is untouched", async () => {
      assert.deepEqual(await footprint(orgB.id), footprintB);
      assert.equal((await db.select().from(members).where(and(eq(members.organizationId, orgB.id), eq(members.userId, shared.id)))).length, 1);
    });

    /* ============================================================ the ledger after a restore */
    console.log("A restore that brings a deleted organization back");
    await check("replaying the ledger deletes it again; already-gone organizations are skipped", async () => {
      await runInOrganization(orgD.id, async () => {
        const cmp = await campaign(orgD.id, "D cold");
        const p = await person(orgD.id, "dee");
        await enroll(p.id, cmp.id);
      });
      const ledger = [orgC.id, orgD.id].map((id) => JSON.stringify({ jobId: randomUUID(), organizationId: id, requestedBy: "e2e", completedAt: new Date().toISOString() })).join("\n") + "\nnot json\n";
      const dry = await reapplyDeletions(ledger, { apply: false });
      assert.deepEqual({ listed: dry.listed, invalid: dry.invalid, present: dry.present, deleted: dry.deleted }, { listed: 2, invalid: 1, present: [orgD.id], deleted: 0 });
      const applied = await reapplyDeletions(ledger, { apply: true });
      assert.equal(applied.deleted, 1);
      assert.deepEqual(await footprint(orgD.id), {});
      assert.deepEqual(await footprint(orgB.id), footprintB);
    });
  } finally {
    await db.update(recoveryHolds).set({ releasedAt: new Date(), releasedBy: "e2e cleanup" }).where(sql`${recoveryHolds.releasedAt} is null`);
    const remaining = (await db.select({ id: organizations.id }).from(organizations).where(inArray(organizations.id, all.map((o) => o.id)))).map((o) => o.id);
    for (const id of remaining) await jobs.deleteOrganizationRows(id).catch((error: unknown) => console.error(`cleanup ${id}: ${error instanceof Error ? error.message : error}`));
    await db.delete(tenantDeletionJobs).where(inArray(tenantDeletionJobs.organizationId, all.map((o) => o.id)));
    await db.delete(users).where(sql`${users.email} like ${`%-${tag}@example.com`}`);
    rmSync(ledgerDir, { recursive: true, force: true });
  }
  console.log(`\n${passed} checks passed. Fake Gmail, Emailit and Baserow only: nothing left this machine.`);
}

main().then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});

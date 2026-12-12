/**
 * Phase 5 (docs/baserow-cloud/plan.md §3.4) end to end on a local disposable
 * database: approved revisions are kept (append-only), enrollments are
 * stamped, a new approval moves or keeps each enrollment by its state, a lead
 * mid-sequence keeps its drafts and its strategy, and another organization
 * can neither see nor approve the campaign.
 *
 *   bun run --conditions=react-server scripts/e2e/campaign-revisions.ts
 *
 * Needs scripts/create-campaign-revisions.ts. Sends nothing and calls no
 * model: drafts are inserted directly. Removes everything it made; refuses a
 * non-local DATABASE_URL.
 */
import assert from "node:assert/strict";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}
globalThis.fetch = (async (input: unknown) => {
  throw new Error(`Live network call attempted in a test: ${String(input).split("?")[0]}`);
}) as unknown as typeof fetch;

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

const brief = (objective: string) => ({
  objective, audience: "Heads of sales at B2B software companies", positioning: "Faster outbound research",
  claims: "Only claims shown in the thread", instructions: "",
});
const step = (objective: string, waitDays: number) => ({
  objective, approach: "Short and specific", subjectInstructions: "Plain, under six words", bodyInstructions: "Three sentences",
  cta: "Ask for a short call", waitDays, stopConditions: "Any reply",
});
const STEPS = [step("Open the conversation", 0), step("Follow up once", 3)];

async function main() {
  const { and, eq, sql } = await import("drizzle-orm");
  const { randomUUID } = await import("node:crypto");
  const { db } = await import("@/lib/db");
  const { organizations } = await import("@/lib/auth/schema");
  const { runInOrganization } = await import("@/lib/tenancy/scope");
  const { people } = await import("@/lib/leads/schema");
  const { outreachCampaigns, outreachLeads, outreachEmails, outreachEmailDrafts, outreachCampaignRevisions } = await import("@/lib/outreach/schema");
  const strategy = await import("@/lib/outreach/intelligence/strategy");
  const { draftStillCurrent, personalizationContext } = await import("@/lib/outreach/intelligence/personalization");

  const tag = Date.now().toString(36);
  const [orgA] = await db.insert(organizations).values({ name: `Revisions E2E A ${tag}`, slug: `rev-e2e-a-${tag}` }).returning();
  const [orgB] = await db.insert(organizations).values({ name: `Revisions E2E B ${tag}`, slug: `rev-e2e-b-${tag}` }).returning();

  try {
    const inA = <T>(fn: () => Promise<T>) => runInOrganization(orgA.id, fn);
    const campaign = await inA(async () => (await db.insert(outreachCampaigns).values({ organizationId: orgA.id, name: `Revisions ${tag}`, status: "paused" }).returning())[0]);
    const lead = async (name: string) => inA(async () => {
      const [person] = await db.insert(people).values({ organizationId: orgA.id, email: `${name}-${tag}@example.com`, firstName: name, fullName: name, source: "e2e" }).returning();
      return (await db.insert(outreachLeads).values({ personId: person.id, campaignId: campaign.id, email: person.email }).returning())[0];
    });
    const revisionOf = async (id: string) => (await db.select({ r: outreachLeads.campaignRevision }).from(outreachLeads).where(eq(outreachLeads.id, id)))[0]?.r ?? null;
    const draft = (leadId: string, stepNumber: number, revision: number, status: "ready" | "approved" = "approved") => inA(async () =>
      (await db.insert(outreachEmailDrafts).values({ organizationId: orgA.id, id: randomUUID(), campaignId: campaign.id, leadId, step: stepNumber,
        strategyRevision: revision, cacheKey: `e2e-${leadId}-${stepNumber}-${revision}`, status, subject: "Hello", body: "A short note." }).returning())[0]);
    const draftStatus = async (id: string) => (await db.select({ s: outreachEmailDrafts.status }).from(outreachEmailDrafts).where(eq(outreachEmailDrafts.id, id)))[0]?.s;

    console.log("First approval");
    await check("saving and approving revision 1 records an append-only revision", async () => {
      const saved = await inA(() => strategy.saveCampaignIntelligence(campaign.id, 0, { mode: "manual", brief: brief("Book meetings"), steps: STEPS }));
      assert.equal(saved.revision, 1);
      const approved = await inA(() => strategy.approveCampaignIntelligence(campaign.id, 1, "tester"));
      assert.deepEqual(approved.switched, { moved: 0, kept: 0, stopped: 0, suppressed: 0 });
      const rows = await db.select().from(outreachCampaignRevisions).where(eq(outreachCampaignRevisions.campaignId, campaign.id));
      assert.equal(rows.length, 1);
      assert.equal(rows[0].revision, 1);
      assert.equal(rows[0].approvedBy, "tester");
      assert.equal(rows[0].brief.objective, "Book meetings");
      assert.ok("outreach" in rows[0].promptVersions);
      await assert.rejects(db.update(outreachCampaignRevisions).set({ approvedBy: "someone else" }).where(eq(outreachCampaignRevisions.id, rows[0].id)));
    });

    const fresh = await lead("fresh");
    const mid = await lead("mid");
    const claimed = await lead("claimed");
    const replied = await lead("replied");
    const blocked = await lead("blocked");
    await check("new enrollments are stamped with the latest approved revision", async () => {
      for (const item of [fresh, mid, claimed, replied, blocked]) assert.equal(await revisionOf(item.id), 1);
    });

    // States: mid has sent step 1; claimed has a scheduled (unsettled) step 1; replied and blocked are stopped.
    await db.update(outreachLeads).set({ currentStep: 1, sequenceStatus: "in_follow_up" }).where(eq(outreachLeads.id, mid.id));
    await db.insert(outreachEmails).values({ leadId: mid.id, stepNumber: 1, status: "sent", sentAt: new Date(), strategyRevision: 1 });
    await db.insert(outreachEmails).values({ leadId: claimed.id, stepNumber: 1, status: "scheduled" });
    await db.update(outreachLeads).set({ sequenceStatus: "reply_received" }).where(eq(outreachLeads.id, replied.id));
    await db.update(outreachLeads).set({ sequenceStatus: "suppressed" }).where(eq(outreachLeads.id, blocked.id));
    const freshDraft = await draft(fresh.id, 1, 1);
    const midDraft = await draft(mid.id, 2, 1);

    console.log("A new revision");
    await check("saving revision 2 retires the drafts of leads not yet emailed, not of leads mid-sequence", async () => {
      // Steps cannot change once a lead has sent; the brief can.
      await assert.rejects(inA(() => strategy.saveCampaignIntelligence(campaign.id, 1, { mode: "manual", brief: brief("Book meetings"), steps: [STEPS[0]] })));
      const saved = await inA(() => strategy.saveCampaignIntelligence(campaign.id, 1, { mode: "manual", brief: brief("Start pilots"), steps: STEPS }));
      assert.equal(saved.revision, 2);
      assert.equal(await draftStatus(freshDraft.id), "superseded");
      assert.equal(await draftStatus(midDraft.id), "approved");
    });
    await check("approving revision 2 moves, keeps, and leaves stopped and suppressed alone", async () => {
      const approved = await inA(() => strategy.approveCampaignIntelligence(campaign.id, 2, "tester"));
      assert.deepEqual(approved.switched, { moved: 1, kept: 2, stopped: 1, suppressed: 1 });
      assert.equal(await revisionOf(fresh.id), 2);
      assert.equal(await revisionOf(mid.id), 1);
      assert.equal(await revisionOf(claimed.id), 1);
      assert.equal(await revisionOf(replied.id), 1);
      assert.equal(await revisionOf(blocked.id), 1);
      const rows = await db.select({ r: outreachCampaignRevisions.revision, brief: outreachCampaignRevisions.brief }).from(outreachCampaignRevisions)
        .where(eq(outreachCampaignRevisions.campaignId, campaign.id)).orderBy(outreachCampaignRevisions.revision);
      assert.deepEqual(rows.map((row) => [row.r, row.brief.objective]), [[1, "Book meetings"], [2, "Start pilots"]]);
    });
    await check("a later enrollment is stamped with revision 2", async () => {
      assert.equal(await revisionOf((await lead("later")).id), 2);
    });
    await check("drafts are written from the lead's own revision: old brief mid-sequence, new brief otherwise", async () => {
      const mine = await inA(() => personalizationContext(campaign.id, mid.id, 2));
      assert.equal(mine.strategy.revision, 1);
      assert.equal(mine.strategy.brief.objective, "Book meetings");
      const theirs = await inA(() => personalizationContext(campaign.id, fresh.id, 1));
      assert.equal(theirs.strategy.revision, 2);
      assert.equal(theirs.strategy.brief.objective, "Start pilots");
    });
    await check("the send gate accepts the mid-sequence lead's revision-1 draft and refuses a revision-2 one for it", async () => {
      await db.update(outreachCampaigns).set({ status: "active" }).where(eq(outreachCampaigns.id, campaign.id));
      // Joined like the scheduler's final gate, so the lead column renders qualified.
      const gate = (draftId: string, revision: number) => inA(async () => (await db.select({ ok: draftStillCurrent(draftId, 2, revision, true) })
        .from(outreachLeads).innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
        .where(eq(outreachLeads.id, mid.id)))[0]?.ok);
      assert.equal(await gate(midDraft.id, 1), true);
      await db.update(outreachEmailDrafts).set({ status: "superseded" }).where(eq(outreachEmailDrafts.id, midDraft.id));
      const wrong = await draft(mid.id, 2, 2);
      assert.equal(await gate(wrong.id, 2), false);
      await db.update(outreachCampaigns).set({ status: "paused" }).where(eq(outreachCampaigns.id, campaign.id));
    });

    console.log("Isolation");
    await check("another organization cannot approve the campaign or see its revisions", async () => {
      await assert.rejects(runInOrganization(orgB.id, () => strategy.approveCampaignIntelligence(campaign.id, 2, "intruder")));
      const visible = await runInOrganization(orgB.id, async () => {
        const { inOrg } = await import("@/lib/tenancy/scope");
        return db.select().from(outreachCampaignRevisions).where(and(inOrg(outreachCampaignRevisions), eq(outreachCampaignRevisions.campaignId, campaign.id)));
      });
      assert.equal(visible.length, 0);
      const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(outreachCampaignRevisions).where(eq(outreachCampaignRevisions.organizationId, orgB.id));
      assert.equal(n, 0);
    });
  } finally {
    await cleanup([orgA.id, orgB.id]);
  }
  console.log(`\n${passed} checks passed`);
  process.exit(0);
}

/** Triggers off for cleanup (append-only tables), as the demo seeders do — local disposable databases only. */
async function cleanup(orgIds: string[]) {
  const { sql } = await import("drizzle-orm");
  const { db } = await import("@/lib/db");
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    for (const org of orgIds) {
      await tx.execute(sql`delete from outreach_emails where lead_id in (select l.id from outreach_leads l join outreach_campaigns c on c.id = l.campaign_id where c.organization_id = ${org})`);
      await tx.execute(sql`delete from outreach_email_drafts where organization_id = ${org}`);
      await tx.execute(sql`delete from outreach_campaign_revisions where organization_id = ${org}`);
      await tx.execute(sql`delete from outreach_leads where campaign_id in (select id from outreach_campaigns where organization_id = ${org})`);
      await tx.execute(sql`delete from outreach_campaigns where organization_id = ${org}`);
      for (const table of ["lead_duplicate_reviews", "lead_identities", "discovery_identity_keys", "audit_events"]) {
        await tx.execute(sql`delete from ${sql.identifier(table)} where organization_id = ${org}`);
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

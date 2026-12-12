/**
 * Phase 4 (docs/baserow-cloud/plan.md §5.1) end to end on a local disposable
 * database: suppression scopes, clearing, Outreach Eligibility, identities and
 * duplicate reviews, audit, and isolation between two organizations.
 *
 *   bun run --conditions=react-server scripts/e2e/suppression-scopes.ts
 *
 * Needs scripts/create-identity-suppression-tables.ts. Creates two
 * organizations, removes everything it made, refuses a non-local DATABASE_URL.
 * Sends nothing: no network is used.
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

async function main() {
  const { and, eq } = await import("drizzle-orm");
  const { db } = await import("@/lib/db");
  const { organizations } = await import("@/lib/auth/schema");
  const { runInOrganization } = await import("@/lib/tenancy/scope");
  const { people, companies, leadIdentities, leadDuplicateReviews } = await import("@/lib/leads/schema");
  const { outreachCampaigns, outreachLeads, suppressionList } = await import("@/lib/outreach/schema");
  const { auditEvents } = await import("@/lib/audit/schema");
  const service = await import("@/lib/suppression/service");
  const { eligibilityFor } = await import("@/lib/suppression/eligibility.server");
  const { suppressionFreshness } = await import("@/lib/suppression/freshness.server");
  const { setPersonDoNotContact, clearPersonDoNotContact, isPersonDoNotContact } = await import("@/lib/crm/policies");
  const reviews = await import("@/lib/leads/duplicateReviews.server");

  const tag = Date.now().toString(36);
  const [orgA] = await db.insert(organizations).values({ name: `Suppression E2E A ${tag}`, slug: `supp-e2e-a-${tag}` }).returning();
  const [orgB] = await db.insert(organizations).values({ name: `Suppression E2E B ${tag}`, slug: `supp-e2e-b-${tag}` }).returning();
  const actor = { type: "integration" as const, ref: "e2e" };

  try {
    const a = await runInOrganization(orgA.id, async () => {
      const [company] = await db.insert(companies).values({ organizationId: orgA.id, domain: `acme-${tag}.test`, name: "Acme", source: "e2e" }).returning();
      const person = (email: string, first: string, last: string, extra: Partial<typeof people.$inferInsert> = {}) =>
        db.insert(people).values({ organizationId: orgA.id, email, firstName: first, lastName: last, fullName: `${first} ${last}`, companyId: company.id, source: "e2e", ...extra }).returning().then((r) => r[0]);
      const ana = await person(`ana-${tag}@example.com`, "Ana", "Lima");
      const bob = await person(`bob-${tag}@example.com`, "Bob", "Stone");
      const carol = await person(`carol-${tag}@example.com`, "Carol", "Ng");
      const anaAgain = await person(`ana.lima-${tag}@example.com`, "Ana", "Lima");
      const [campaign] = await db.insert(outreachCampaigns).values({ organizationId: orgA.id, name: `E2E ${tag}`, status: "active" }).returning();
      const lead = (p: { id: string; email: string | null }) =>
        db.insert(outreachLeads).values({ personId: p.id, campaignId: campaign.id, email: p.email, nextSendAt: new Date() }).returning().then((r) => r[0]);
      const leads = { ana: await lead(ana), bob: await lead(bob), carol: await lead(carol) };
      return { company, ana, bob, carol, anaAgain, campaign, leads };
    });
    const bPerson = await runInOrganization(orgB.id, async () =>
      (await db.insert(people).values({ organizationId: orgB.id, email: a.ana.email, firstName: "Ana", lastName: "Lima", source: "e2e" }).returning())[0]);

    const leadStatus = (id: string) => db.select({ s: outreachLeads.sequenceStatus }).from(outreachLeads).where(eq(outreachLeads.id, id)).then((r) => r[0]?.s);
    const listRow = (org: string, email: string) => db.select().from(suppressionList)
      .where(and(eq(suppressionList.organizationId, org), eq(suppressionList.email, email.toLowerCase()))).then((r) => r[0]);
    const audits = (org: string, action: string) => db.select().from(auditEvents)
      .where(and(eq(auditEvents.organizationId, org), eq(auditEvents.action, action)));

    console.log("Identities and duplicate reviews");
    await check("identities backfilled by trigger (email + name_company)", async () => {
      const rows = await db.select().from(leadIdentities).where(eq(leadIdentities.personId, a.ana.id));
      assert.ok(rows.some((r) => r.type === "email" && r.value === a.ana.email));
      assert.ok(rows.some((r) => r.type === "name_company"));
    });
    await check("same name at the same company opens a review on the newer person only", async () => {
      const rows = await db.select().from(leadDuplicateReviews).where(eq(leadDuplicateReviews.organizationId, orgA.id));
      const nc = rows.filter((r) => r.reason === "same_name_company");
      assert.equal(nc.length, 1);
      assert.equal(nc[0].personId, a.anaAgain.id);
      assert.deepEqual(nc[0].matchedPersonIds, [a.ana.id]);
    });
    await check("another organization sees no reviews and cannot resolve one", async () => {
      const [review] = await runInOrganization(orgA.id, () => reviews.listDuplicateReviews("open"));
      assert.ok(review);
      assert.equal((await runInOrganization(orgB.id, () => reviews.listDuplicateReviews("open"))).length, 0);
      await assert.rejects(runInOrganization(orgB.id, () => reviews.resolveDuplicateReview(review.id, "duplicate", "intruder")), (e: Error & { status?: number }) => e.status === 404);
    });
    await check("resolving a review is recorded and final", async () => {
      const [review] = await runInOrganization(orgA.id, () => reviews.listDuplicateReviews("open"));
      const done = await runInOrganization(orgA.id, () => reviews.resolveDuplicateReview(review.id, "not_duplicate", "e2e tester"));
      assert.equal(done.status, "not_duplicate");
      assert.equal((await audits(orgA.id, "duplicate_review.not_duplicate")).length, 1);
      await assert.rejects(runInOrganization(orgA.id, () => reviews.resolveDuplicateReview(review.id, "duplicate", "e2e tester")), (e: Error & { status?: number }) => e.status === 409);
    });

    console.log("Scopes");
    await check("an unsubscribe is the whole person: Do Not Contact, person-scope block, enrollment stopped, audited", async () => {
      const result = await runInOrganization(orgA.id, () => service.suppress({ event: "unsubscribe", email: a.ana.email, note: "e2e", source: "unsubscribe_link", actor }));
      assert.equal(result.scope, "person");
      assert.equal(result.personId, a.ana.id);
      assert.equal(await runInOrganization(orgA.id, () => isPersonDoNotContact(db, a.ana.id)), true);
      assert.equal((await listRow(orgA.id, a.ana.email!))?.scope, "person");
      assert.equal(await leadStatus(a.leads.ana.id), "suppressed");
      assert.equal((await audits(orgA.id, "suppression.person_added")).length, 1);
    });
    await check("the same address in another organization is untouched", async () => {
      assert.equal(await listRow(orgB.id, a.ana.email!), undefined);
      assert.equal(await runInOrganization(orgB.id, () => isPersonDoNotContact(db, bPerson.id)), false);
    });
    await check("a hard bounce is the address only: no Do Not Contact", async () => {
      const result = await runInOrganization(orgA.id, () => service.suppress({ event: "hard_bounce", email: a.bob.email, note: "e2e", source: "emailit", actor }));
      assert.equal(result.scope, "address");
      assert.equal(await runInOrganization(orgA.id, () => isPersonDoNotContact(db, a.bob.id)), false);
      assert.equal((await listRow(orgA.id, a.bob.email!))?.scope, "address");
      assert.equal(await leadStatus(a.leads.bob.id), "bounced");
      assert.equal((await audits(orgA.id, "suppression.address_added")).length, 1);
    });
    await check("an unsubscribe for an unknown address blocks the address", async () => {
      const email = `nobody-${tag}@example.com`;
      const result = await runInOrganization(orgA.id, () => service.suppress({ event: "unsubscribe", email, note: "e2e", source: "unsubscribe_link", actor }));
      assert.equal(result.scope, "address");
      assert.equal((await listRow(orgA.id, email))?.reason, "unsubscribed");
    });

    console.log("Eligibility");
    await check("person, address and eligible; another organization's ids are absent", async () => {
      const rows = await runInOrganization(orgA.id, () => eligibilityFor([a.ana.id, a.bob.id, a.carol.id, bPerson.id]));
      const by = new Map(rows.map((r) => [r.personId, r.eligibility]));
      assert.equal(by.get(a.ana.id), "person_suppressed");
      assert.equal(by.get(a.bob.id), "address_suppressed");
      assert.equal(by.get(a.carol.id), "eligible");
      assert.equal(by.has(bPerson.id), false);
      assert.equal((await runInOrganization(orgA.id, () => suppressionFreshness())).state, "not_applicable");
    });

    console.log("Clearing");
    await check("clearing Do Not Contact lifts the person-scope block", async () => {
      await runInOrganization(orgA.id, () => clearPersonDoNotContact({ personId: a.ana.id, reason: "e2e", source: "human", actorType: "authenticated_operator" }));
      assert.equal(await listRow(orgA.id, a.ana.email!), undefined);
      assert.equal((await audits(orgA.id, "suppression.person_cleared")).length, 1);
    });
    await check("clearing Do Not Contact keeps an earlier bounce block", async () => {
      await runInOrganization(orgA.id, () => service.suppress({ event: "hard_bounce", email: a.carol.email, note: "e2e", source: "emailit", actor }));
      await runInOrganization(orgA.id, () => setPersonDoNotContact({ personId: a.carol.id, reason: "e2e", source: "human", actorType: "authenticated_operator" }));
      assert.equal((await listRow(orgA.id, a.carol.email!))?.scope, "address");
      await runInOrganization(orgA.id, () => clearPersonDoNotContact({ personId: a.carol.id, reason: "e2e", source: "human", actorType: "authenticated_operator" }));
      assert.equal((await listRow(orgA.id, a.carol.email!))?.reason, "bounced");
    });
    await check("an address block is lifted only as an address, and audited", async () => {
      await runInOrganization(orgA.id, () => service.suppress({ event: "complaint", email: a.ana.email, note: "e2e", source: "emailit", actor }));
      await assert.rejects(runInOrganization(orgA.id, () => service.unsuppressAddress(a.ana.email!, "admin", "")), (e: Error & { status?: number }) => e.status === 409);
      await runInOrganization(orgA.id, () => service.unsuppressAddress(a.bob.email!, "admin", "e2e"));
      assert.equal(await listRow(orgA.id, a.bob.email!), undefined);
      assert.equal((await audits(orgA.id, "suppression.address_cleared")).length, 1);
      await assert.rejects(runInOrganization(orgB.id, () => service.unsuppressAddress(a.carol.email!, "intruder", "")), (e: Error & { status?: number }) => e.status === 404);
    });
    await check("manual person scope by email sets Do Not Contact", async () => {
      const result = await runInOrganization(orgA.id, () => service.suppress({ event: "manual_person", scope: "person", email: a.bob.email, note: "e2e", source: "ui", actor: { type: "authenticated_operator", ref: "tester" } }));
      assert.equal(result.personId, a.bob.id);
      assert.equal(await runInOrganization(orgA.id, () => isPersonDoNotContact(db, a.bob.id)), true);
    });
  } finally {
    await cleanup([orgA.id, orgB.id]);
  }
  console.log(`\n${passed} checks passed`);
  process.exit(0);
}

/**
 * crm_events is append-only (a trigger refuses DELETE), so cleanup runs with
 * triggers off, as the demo seeders do — local disposable databases only.
 */
async function cleanup(orgIds: string[]) {
  const { sql } = await import("drizzle-orm");
  const { db } = await import("@/lib/db");
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    for (const org of orgIds) {
      const personIds = sql`(select id from people where organization_id = ${org})`;
      await tx.execute(sql`delete from crm_events where person_id in ${personIds}`);
      await tx.execute(sql`delete from crm_person_contact_policies where person_id in ${personIds}`);
      for (const table of ["audit_events", "outreach_suppression_list", "lead_duplicate_reviews", "lead_identities", "discovery_identity_keys", "channel_settings"]) {
        await tx.execute(sql`delete from ${sql.identifier(table)} where organization_id = ${org}`);
      }
      await tx.execute(sql`delete from outreach_leads where campaign_id in (select id from outreach_campaigns where organization_id = ${org})`);
      await tx.execute(sql`delete from outreach_campaigns where organization_id = ${org}`);
      await tx.execute(sql`delete from people where organization_id = ${org}`);
      await tx.execute(sql`delete from companies where organization_id = ${org}`);
      await tx.execute(sql`delete from organizations where id = ${org}`);
    }
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

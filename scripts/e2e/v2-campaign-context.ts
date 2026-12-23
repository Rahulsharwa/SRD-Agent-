/**
 * Phase 3 proof on a disposable local database: a V2 campaign is created with
 * its context and five stages, keeps them through saves, snapshots them on
 * approval, changes context only as a new revision (type fixed), and a person
 * cannot be open in two V2 campaigns of different types.
 *
 *   DATABASE_URL=postgres://…@127.0.0.1:…/<throwaway> bun run --conditions=react-server scripts/e2e/v2-campaign-context.ts
 */
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

const url = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost", "::1"].includes(url.hostname)) throw new Error("Refusing to run against a non-local DATABASE_URL.");

const { db } = await import("@/lib/db");
const { runInOrganization } = await import("@/lib/tenancy/scope");
const { createCampaign, getCampaign } = await import("@/lib/outreach/campaigns");
const { saveCampaignIntelligence, approveCampaignIntelligence, updateCampaignContext } = await import("@/lib/outreach/intelligence/strategy");
const { addPeopleToEmailCampaign } = await import("@/lib/leads/campaignAssignments");
const { importRowsForCampaign } = await import("@/lib/outreach/leadImport");
const { defaultContext } = await import("@/lib/outreach/v2/context");
const { isV2Campaign } = await import("@/lib/outreach/v2/version");
const { outreachCampaignRevisions, outreachEmailDrafts } = await import("@/lib/outreach/schema");
const { people } = await import("@/lib/leads/schema");

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`);
  if (!ok) failures += 1;
}
async function rejects(name: string, run: () => Promise<unknown>, pattern: RegExp) {
  try { await run(); check(name, false, "no error"); } catch (error) { check(name, pattern.test(String((error as Error).message)), (error as Error).message); }
}

const orgId = randomUUID();
const userId = randomUUID();
await db.execute(sql`insert into organizations (id, name, slug, created_at) values (${orgId}::uuid, 'Phase 3 Org', ${`p3-${orgId.slice(0, 8)}`}, now())`);
await db.execute(sql`insert into users (id, name, email, email_verified, created_at, updated_at) values (${userId}, 'Tester', ${`t-${orgId.slice(0, 8)}@example.test`}, true, now(), now())`).catch(() => undefined);

await runInOrganization(orgId, async () => {
  const event = { ...defaultContext("event", "Asia/Kolkata"), eventName: "Synthetic Expo 2027", eventStart: "2027-03-10", eventEnd: "2027-03-12",
    eventLocation: "Pune", primaryOffering: "Operator training", objective: "Meet at the expo" };
  const corporate = { ...defaultContext("corporate", "Asia/Kolkata"), primaryOffering: "Operator training", objective: "Introduce the programme" };

  const legacy = await createCampaign({ name: "Legacy", ai: { mode: "manual" } });
  check("a campaign without a context stays on the legacy path", !isV2Campaign(legacy) && (legacy.intelligence?.steps.length ?? -1) === 0);

  const expo = await createCampaign({ name: "Expo", ai: { mode: "manual" }, context: event });
  check("a V2 campaign starts with five stages and its context", isV2Campaign(expo) && expo.intelligence?.steps.length === 5 && expo.intelligence.context?.eventName === "Synthetic Expo 2027");
  check("the brief is prefilled from the context", expo.intelligence?.brief.objective === "Meet at the expo" && expo.intelligence.brief.positioning === "Operator training");

  const brief = { objective: "Meet at the expo", audience: "Plant heads", positioning: "Operator training", claims: "Approved claims only", instructions: "" };
  await rejects("a V2 save with four stages is refused", () => saveCampaignIntelligence(expo.id, 0, { mode: "manual", brief, steps: expo.intelligence!.steps.slice(0, 4) }), /exactly 5 stages/);
  const saved = await saveCampaignIntelligence(expo.id, 0, { mode: "manual", brief, steps: expo.intelligence!.steps.map((step) => ({ ...step, waitDays: 40 })) });
  check("a save keeps the context and the schedule's timing", saved.context?.eventStart === "2027-03-10" && saved.steps.map((step) => step.waitDays).join() === "0,7,7,5,6");

  await approveCampaignIntelligence(expo.id, 1, userId);
  const [revision] = await db.select().from(outreachCampaignRevisions).where(eq(outreachCampaignRevisions.campaignId, expo.id));
  check("the approved revision snapshots the context", (revision?.campaignSnapshot as { context?: { eventName?: string } }).context?.eventName === "Synthetic Expo 2027");
  check("the approved revision records the V2 prompt versions", "v2FirstTouch" in (revision?.promptVersions ?? {}));

  // An unsent draft written for the old dates is retired by a context change.
  const [person] = await db.insert(people).values({ organizationId: orgId, email: "ravi@synthetic.test", firstName: "Ravi", source: "e2e:v2" } as never).returning();
  const added = await addPeopleToEmailCampaign(expo.id, [person!.id]);
  check("a person joins the event campaign", added.added === 1);
  const [lead] = await db.execute<{ id: string }>(sql`select id from outreach_leads where campaign_id = ${expo.id}::uuid`).then((r) => (Array.isArray(r) ? r : (r as { rows: { id: string }[] }).rows));
  await db.insert(outreachEmailDrafts).values({ organizationId: orgId, id: randomUUID(), campaignId: expo.id, leadId: lead!.id, step: 1, status: "ready", subject: "Old", body: "Old dates",
    cacheKey: "k", strategyRevision: 1 } as never);

  await rejects("the campaign type cannot change", () => updateCampaignContext(expo.id, 1, { ...corporate }), /type is fixed/);
  await rejects("a stale revision is refused", () => updateCampaignContext(expo.id, 0, { ...event, eventStart: "2027-04-01", eventEnd: "2027-04-02" }), /changed/);
  const moved = await updateCampaignContext(expo.id, 1, { ...event, eventStart: "2027-04-01", eventEnd: "2027-04-02" });
  check("a context change is a new, unapproved revision", moved.intelligence.revision === 2 && moved.intelligence.approvedAt === null && moved.intelligence.context?.eventStart === "2027-04-01");
  check("a context change retires unsent drafts", moved.retiredDrafts === 1);
  check("history keeps the old context", moved.intelligence.history[0]?.context?.eventStart === "2027-03-10");

  const office = await createCampaign({ name: "Office", ai: { mode: "manual" }, context: corporate });
  const conflict = await addPeopleToEmailCampaign(office.id, [person!.id]);
  check("a person open in an Event campaign is not added to a Corporate one", conflict.added === 0 && conflict.skippedOtherCampaignType === 1, conflict);
  const imported = await importRowsForCampaign(office.id, [{ email: "ravi@synthetic.test" } as never], { source: "api", filename: null, mapping: {}, firstRow: 0 });
  check("the import path refuses the same person with the reason", "failed" in imported && imported.imported === 0 && /Event Outreach campaign "Expo"/.test(imported.failed[0]?.error ?? ""), imported);
  const legacyAdd = await addPeopleToEmailCampaign(legacy.id, [person!.id]);
  check("legacy campaigns are unaffected", legacyAdd.added === 1);
  const sameType = await createCampaign({ name: "Expo 2", ai: { mode: "manual" }, context: event });
  check("a second campaign of the same type is allowed", (await addPeopleToEmailCampaign(sameType.id, [person!.id])).added === 1);

  await db.execute(sql`update outreach_leads set sequence_status = 'sequence_completed' where campaign_id in (${expo.id}::uuid, ${sameType.id}::uuid)`);
  check("once the event sequence is finished the person may join", (await addPeopleToEmailCampaign(office.id, [person!.id])).added === 1);
  check("getCampaign reads the context back", isV2Campaign(await getCampaign(office.id)));

  // --- One cold sequence at a time: a started campaign's open enrollment keeps a person out of a V2 one, unless it allows overlap. ---
  const newPerson = async (name: string) => (await db.insert(people).values({ organizationId: orgId, email: `${name.toLowerCase()}@synthetic.test`, firstName: name,
    source: "e2e:v2" } as never).returning())[0]!;
  const start = (...ids: string[]) => db.execute(sql`update outreach_campaigns set status = 'active' where id in (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})`);
  const legacyRunning = await createCampaign({ name: "Legacy running" });
  const asha = await newPerson("Asha");
  await addPeopleToEmailCampaign(legacyRunning.id, [asha.id]);
  await start(legacyRunning.id);
  const strict = await createCampaign({ name: "Strict corporate", ai: { mode: "manual" }, context: corporate });
  const refused = await addPeopleToEmailCampaign(strict.id, [asha.id]);
  check("a person open in a running email campaign is not added to a V2 one", refused.added === 0 && refused.skippedOtherCampaignType === 1, refused);
  const refusedImport = await importRowsForCampaign(strict.id, [{ email: asha.email } as never], { source: "api", filename: null, mapping: {}, firstRow: 0 });
  check("the import path gives the reason", "failed" in refusedImport && refusedImport.imported === 0 && /email campaign "Legacy running"/.test(refusedImport.failed[0]?.error ?? ""), refusedImport);
  const lenient = await createCampaign({ name: "Overlapping corporate", ai: { mode: "manual" }, context: { ...corporate, allowOverlap: true } });
  check("a V2 campaign that allows overlap takes them", (await addPeopleToEmailCampaign(lenient.id, [asha.id])).added === 1);
  const draftOnly = await createCampaign({ name: "Not started" });
  const bo = await newPerson("Bo");
  await addPeopleToEmailCampaign(draftOnly.id, [bo.id]);
  check("an enrollment in a campaign that never started does not count", (await addPeopleToEmailCampaign(strict.id, [bo.id])).added === 1);

  const [left, right] = [await createCampaign({ name: "Left", ai: { mode: "manual" }, context: corporate }), await createCampaign({ name: "Right", ai: { mode: "manual" }, context: corporate })];
  await start(left.id, right.id);
  const cleo = await newPerson("Cleo");
  const both = await Promise.all([addPeopleToEmailCampaign(left.id, [cleo.id]), addPeopleToEmailCampaign(right.id, [cleo.id])]);
  check("two enrollments of one person at once: exactly one passes", both.reduce((sum, item) => sum + item.added, 0) === 1, both.map((item) => item.added));
  const dee = await newPerson("Dee");
  const raced = await Promise.all([importRowsForCampaign(left.id, [{ email: dee.email } as never], { source: "api", filename: null, mapping: {}, firstRow: 0 }),
    addPeopleToEmailCampaign(right.id, [dee.id])]);
  check("an import racing a direct add: exactly one passes", ("imported" in raced[0] ? raced[0].imported : 0) + raced[1].added === 1, raced);
});

console.log(failures ? `\n${failures} failed` : "\nAll Phase 3 checks passed");
process.exit(failures ? 1 : 0);

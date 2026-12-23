/**
 * Phase 4 proof on a disposable local database, with the model stubbed by
 * synthetic (not fixture) outputs and a fake Gmail transport:
 *
 *   DATABASE_SSL=disable DATABASE_URL=postgres://…@127.0.0.1:…/<throwaway> \
 *     bun run --conditions=react-server scripts/e2e/v2-campaign-send.ts
 *
 * Agent 01 runs once per enrollment and its step-0 row never reaches any email
 * path; Agents 02/03 write Body_Text with the audit in agent_output; the send
 * is gated by stage timing (wait, missed window, missing date), live vs
 * preview, and agent decisions; follow-ups thread on the first touch; one
 * send per stage; Gmail sends store no HTML copy.
 */
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { firstTouchOrHold, followUpOutput, openRouterStub, researchOutput, sequenceOutput } from "./v2/synthetic";

const url = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost", "::1"].includes(url.hostname)) throw new Error("Refusing to run against a non-local DATABASE_URL.");
process.env.BETTER_AUTH_URL = "https://agentsdr-test.example";
delete process.env.PAUSE_EMAIL_OUTBOUND;

const { db } = await import("@/lib/db");
const { runInOrganization } = await import("@/lib/tenancy/scope");
const { gridProviderCredentials, gridProviders } = await import("@/lib/grid/schema");
const { encryptIntegrationCredentials } = await import("@/lib/integrations/credentials");
const { saveByokSettings } = await import("@/lib/ai/byok");
const { approvePromptVersion, createPromptDraft, publishPromptVersion } = await import("@/lib/agent-prompts/store");
const { promptDraft } = await import("@/lib/agent-prompts/config");
const { v2PackagePrompt } = await import("@/lib/agent-prompts/v2/agents");
const { approveOrganizationProfile } = await import("@/lib/organization-intelligence/store");
const { blankProfile } = await import("@/lib/organization-intelligence/profile");
const { createCampaign, getCampaign, setCampaignStatus, updateCampaignMailboxes } = await import("@/lib/outreach/campaigns");
const { approveCampaignIntelligence, saveCampaignIntelligence } = await import("@/lib/outreach/intelligence/strategy");
const { addPeopleToEmailCampaign } = await import("@/lib/leads/campaignAssignments");
const { updateEmailitConsent } = await import("@/lib/outreach/emailit/campaign");
const { buildMailboxQueues } = await import("@/lib/outreach/buildQueue");
const { runSchedulerTick } = await import("@/lib/outreach/scheduler");
const { personalizationContext, savePersonalized } = await import("@/lib/outreach/intelligence/personalization");
const { listDrafts, reviewDrafts } = await import("@/lib/outreach/intelligence/drafts");
const { defaultContext } = await import("@/lib/outreach/v2/context");
const { emailDigest } = await import("@/lib/imported-leads/activity");
const { mailboxes, outreachEmailDrafts, outreachEmails, outreachLeads, outreachMailboxQueue } = await import("@/lib/outreach/schema");
const { companies, people } = await import("@/lib/leads/schema");
const { leadResearch } = await import("@/lib/research/schema");

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`);
  if (!ok) failures += 1;
}
async function rejects(name: string, run: () => Promise<unknown>, pattern: RegExp) {
  try { await run(); check(name, false, "no error"); } catch (error) {
    const message = `${(error as Error).message} ${((error as Error).cause as Error | undefined)?.message ?? ""}`;
    check(name, pattern.test(message), message.slice(-200));
  }
}

// --- The model: synthetic outputs; the writers hold one person's emails (a genuine blocker). ---
const calls: { agent: string; email: string | null; mode: string }[] = [];
const holdFor = new Set<string>();
globalThis.fetch = openRouterStub((agent, record) => {
  if (agent === "v2Research") return researchOutput(record);
  if (agent === "v2FirstTouch") return firstTouchOrHold(record, holdFor.has(record.person.email ?? ""));
  // Live: the first email is the First-touch writer's, each follow-up the Follow-up writer's; Agent 05 writes previews only.
  if (agent === "v2FollowUp") return followUpOutput(record);
  if (agent === "v2Sequence") return sequenceOutput(record, { thin: holdFor.has(record.person.email ?? "") });
  throw new Error(`unexpected agent ${agent}`);
}, (agent, record) => calls.push({ agent, email: record.person.email, mode: record.context.mode }));

const run = randomUUID().slice(0, 8);
const sent: { to: string; subject: string; text: string; html?: string; inReplyTo?: string; references?: string[]; threadId?: string }[] = [];
const send = async (email: { to: string[]; subject: string; text: string; html?: string; inReplyTo?: string; references?: string[]; threadId?: string }) => {
  sent.push({ ...email, to: email.to[0]! });
  const n = `${run}-${sent.length}`;
  return { id: `g${n}`, messageId: `<g${n}@v2.test>`, threadId: email.threadId ?? `thread-${n}` };
};
const allDays = { timezone: "UTC", days: Object.fromEntries(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
  .map((day) => [day, { enabled: true, from: "00:00", to: "23:59" }])) } as never;
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

const orgId = randomUUID();
const otherId = randomUUID();
const userId = randomUUID();
for (const [id, name] of [[orgId, "Northwind Learning"], [otherId, "Other Org"]] as const) {
  await db.execute(sql`insert into organizations (id, name, slug, created_at) values (${id}::uuid, ${name}, ${`v2s-${id.slice(0, 8)}`}, now())`);
}
await db.execute(sql`insert into users (id, name, email, email_verified, created_at, updated_at) values (${userId}, 'Operator', ${`op-${orgId.slice(0, 8)}@example.test`}, true, now(), now())`);

let foreignLead = "";
let foreignCampaign = "";

await runInOrganization(orgId, async () => {
  await approveOrganizationProfile(blankProfile("Northwind Learning"), 0, userId);
  const [connection] = await db.insert(gridProviders).values({ organizationId: orgId, key: "ai-openrouter-fixture", name: "Fixture", enabled: true,
    config: { aiProviderKey: "openrouter", verification: { status: "verified" } } }).returning();
  await db.insert(gridProviderCredentials).values({ providerId: connection!.id, encryptedPayload: encryptIntegrationCredentials({ apiKey: "fixture-key" }) });
  await saveByokSettings({ connectionId: connection!.id, providers: ["openrouter"], modelsByProvider: { openrouter: ["fixture/model"] },
    defaultModel: { provider: "openrouter", modelId: "fixture/model" }, transcriptionModel: null, byokOnlyConfirmed: false });
  for (const agent of ["v2Research", "v2Sequence", "v2FirstTouch", "v2FollowUp"] as const) {
    await createPromptDraft(agent, 0, promptDraft.parse({ ...v2PackagePrompt(agent, "Northwind Learning"), summary: "V2 e2e" }), userId);
    await approvePromptVersion(agent, 1, userId);
    await publishPromptVersion(agent, 1, userId);
  }
  const [gmail] = await db.insert(mailboxes).values({ organizationId: orgId, status: "connected", emailAddress: `sender-${orgId.slice(0, 8)}@northwind.test`, workingHours: allDays }).returning();

  // People: verified recipients (research row with a verified address), one unverified (preview).
  const person = async (first: string, verified = true) => {
    const email = `${first.toLowerCase()}@contoso.test`;
    const [company] = await db.insert(companies).values({ organizationId: orgId, name: `${first} Works`, domain: `${first.toLowerCase()}-works.test`, source: "manual" }).returning();
    const [row] = await db.insert(people).values({ organizationId: orgId, source: "fixture", email, firstName: first, lastName: "Tester",
      fullName: `${first} Tester`, title: "Head of Operations", companyId: company!.id }).returning();
    await db.insert(leadResearch).values({ organizationId: orgId, subjectKey: `person:${row!.id}`, personId: row!.id, origin: "agent", status: "complete",
      facts: [{ id: "fact-plant", text: `${first}'s team opened a new plant.`, sources: [], grounded: true }], verification: "verified", digest: `d-${row!.id}`,
      emailDigest: verified ? emailDigest(email) : null, emailStatus: verified ? "Verified" : null, researchedAt: new Date(), expiresAt: new Date(Date.now() + 30 * 86_400_000) });
    return row!;
  };
  const [meera, arjun, kavya, ishaan] = [await person("Meera"), await person("Arjun", false), await person("Kavya"), await person("Ishaan")];
  holdFor.add(kavya.email!);

  const brief = { objective: "Introduce the programme", audience: "Operations leaders", positioning: "Practical training", claims: "Only approved facts", instructions: "" };
  const launch = async (name: string, context: ReturnType<typeof defaultContext>, members: { id: string }[]) => {
    const campaign = await createCampaign({ name, ai: { mode: "automatic" }, context });
    const saved = await saveCampaignIntelligence(campaign.id, 0, { mode: "automatic", brief, steps: campaign.intelligence!.steps });
    await approveCampaignIntelligence(campaign.id, saved.revision, userId);
    await addPeopleToEmailCampaign(campaign.id, members.map((member) => member.id));
    for (const lead of await db.select().from(outreachLeads).where(eq(outreachLeads.campaignId, campaign.id))) {
      await updateEmailitConsent(campaign.id, lead.id, "Fixture opted in", userId);
    }
    await updateCampaignMailboxes(campaign.id, [gmail!.id]);
    const current = await getCampaign(campaign.id);
    await setCampaignStatus(campaign.id, "active", current!);
    return campaign;
  };
  const tick = async () => {
    await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, gmail!.id));
    await buildMailboxQueues({ organizationIds: [orgId] });
    for (let i = 0; i < 8; i += 1) {
      await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, gmail!.id));
      await runSchedulerTick({ send });
    }
  };
  const leadOf = async (campaignId: string, personId: string) =>
    (await db.select().from(outreachLeads).where(and(eq(outreachLeads.campaignId, campaignId), eq(outreachLeads.personId, personId))))[0]!;

  // --- Corporate: research → first touch, live, sent once; preview for the unverified address; an agent hold. ---
  const corporate = await launch("Corporate V2", { ...defaultContext("corporate", "Asia/Kolkata"), primaryOffering: "Operator training", objective: "Introduce the programme" },
    [meera, arjun, kavya]);
  await tick();
  const meeraLead = await leadOf(corporate.id, meera.id);
  const [research] = await db.select().from(outreachEmailDrafts).where(and(eq(outreachEmailDrafts.leadId, meeraLead.id), eq(outreachEmailDrafts.step, 0)));
  check("Agent 01 ran once and its plan is the step-0 row", research?.status === "ready" && (research.agentOutput as { action?: string })?.action === "research_ready",
    research?.status);
  const meeraSends = sent.filter((email) => email.to === meera.email);
  const firstDrafts = await db.select().from(outreachEmailDrafts).where(and(eq(outreachEmailDrafts.leadId, meeraLead.id), eq(outreachEmailDrafts.step, 1)));
  check("research made during drafting does not waste a draft", firstDrafts.length === 1, firstDrafts.map((row) => [row.status, row.lastError]));
  check("the first touch went out once, live", meeraSends.length === 1 && calls.some((call) => call.email === meera.email && call.agent === "v2FirstTouch" && call.mode === "live"));
  const [first] = await db.select().from(outreachEmails).where(eq(outreachEmails.leadId, meeraLead.id));
  check("Gmail stores the canonical text, no HTML copy", Boolean(first?.body?.includes("Dear Meera")) && first?.bodyHtml === null, first?.bodyHtml?.slice(0, 40));
  check("the text carries the footer once and the platform's unsubscribe link", (first?.body?.split("Reply stop to end follow-ups.").length ?? 0) - 1 === 1 && /Unsubscribe: /.test(first?.body ?? ""));
  const [firstDraft] = await db.select().from(outreachEmailDrafts).where(and(eq(outreachEmailDrafts.leadId, meeraLead.id), eq(outreachEmailDrafts.step, 1)));
  const audit = firstDraft?.agentOutput as { sales_intelligence?: { techniques_used: unknown[] }; history_draft?: { Body_HTML?: unknown } } | null;
  check("the draft keeps the technique audit, not the model's HTML", firstDraft?.status === "sent" && (audit?.sales_intelligence?.techniques_used.length ?? 0) === 2
    && typeof audit?.history_draft?.Body_HTML === "object", audit?.history_draft?.Body_HTML);
  check("after the first touch the lead waits for FU1 at 09:00 IST, three days on", meeraLead.currentStep === 1 && meeraLead.nextSendAt?.toISOString() === `${new Date(new Date(first!.sentAt!).getTime() + 5.5 * 3_600_000 + 3 * 86_400_000).toISOString().slice(0, 10)}T03:30:00.000Z`,
    meeraLead.nextSendAt);

  const arjunLead = await leadOf(corporate.id, arjun.id);
  const [preview] = await db.select().from(outreachEmailDrafts).where(and(eq(outreachEmailDrafts.leadId, arjunLead.id), eq(outreachEmailDrafts.step, 1)));
  check("an unverified address is held as preview only and nothing is written or sent", arjunLead.holdReason === "preview_only" && !preview
    && !sent.some((email) => email.to === arjun.email), { hold: arjunLead.holdReason, preview: preview?.status });

  const kavyaLead = await leadOf(corporate.id, kavya.id);
  const [held] = await db.select().from(outreachEmailDrafts).where(and(eq(outreachEmailDrafts.leadId, kavyaLead.id), eq(outreachEmailDrafts.step, 1)));
  check("an agent hold is kept as its decision and the lead waits for a person", kavyaLead.holdReason === "needs_review" && held?.status === "failed"
    && (held.agentOutput as { action?: string })?.action === "human_review" && !sent.some((email) => email.to === kavya.email), { hold: kavyaLead.holdReason, draft: held?.status });
  const callsBefore = calls.length;
  await tick();
  check("a held decision is not retried by the scheduler", calls.filter((call) => call.email === kavya.email).length === calls.slice(0, callsBefore).filter((call) => call.email === kavya.email).length);

  // --- Step-0 isolation: research never appears as an email, a count or an approval. ---
  const listed = await listDrafts(corporate.id, { step: 1, page: 1, status: "all", q: "" } as never);
  check("the draft list never shows step 0", listed.rows.every((row) => row.draftId !== research?.id));
  await rejects("step 0 cannot be approved", () => reviewDrafts(corporate.id, [meeraLead.id], 0, "approve", userId), /not in the sequence/);
  const [{ emailsAtZero }] = await db.execute<{ emailsAtZero: number }>(sql`select count(*)::int as "emailsAtZero" from outreach_emails where step_number < 1`);
  check("no email row exists for step 0", emailsAtZero === 0);
  await rejects("the database refuses an email at step 0", () => db.insert(outreachEmails).values({ leadId: meeraLead.id, stepNumber: 0, status: "scheduled",
    mailboxId: gmail!.id, subject: "x", body: "x" }), /check constraint|violates/);

  // --- FU1: due once the first touch is three days old; threaded on it, "Re:" subject; then a person's edit is checked. ---
  await db.update(outreachEmails).set({ sentAt: new Date(Date.now() - 4 * 86_400_000) }).where(eq(outreachEmails.leadId, meeraLead.id));
  await db.update(outreachLeads).set({ nextSendAt: new Date(Date.now() - 60_000) }).where(eq(outreachLeads.id, meeraLead.id));
  const firstMessageId = first?.messageId; const firstThreadId = first?.threadId;
  await tick();
  const fu1 = sent.filter((email) => email.to === meera.email)[1];
  check("FU1 replies on the first touch's thread", Boolean(fu1) && fu1!.subject === `Re: ${meeraSends[0]!.subject}` && fu1!.inReplyTo === firstMessageId
    && fu1!.threadId === firstThreadId && JSON.stringify(fu1!.references) === JSON.stringify([firstMessageId]), fu1 && { subject: fu1.subject, inReplyTo: fu1.inReplyTo, threadId: fu1.threadId });
  const afterFu1 = await leadOf(corporate.id, meera.id);
  check("FU2 is timed from the schedule (day 7 after the first touch) and respects the minimum gap", afterFu1.currentStep === 2
    && afterFu1.nextSendAt !== null && afterFu1.nextSendAt.getTime() >= Date.now() + 23 * 3_600_000, afterFu1.nextSendAt);
  await tick();
  check("a second tick sends nothing more (one send per stage)", sent.filter((email) => email.to === meera.email).length === 2);

  const fu2 = await personalizationContext(corporate.id, meeraLead.id, 3);
  check("FU2 is waiting, not held", fu2.v2?.timing.status === "wait", fu2.v2?.timing);
  const meeraFollowUps = () => calls.filter((call) => call.email === meera.email && call.agent === "v2FollowUp");
  check("FU1 was one Follow-up writer run, live, and Agent 05 was never asked", meeraFollowUps().length === 1 && meeraFollowUps()[0]!.mode === "live"
    && !calls.some((call) => call.email === meera.email && call.agent === "v2Sequence"), calls.filter((call) => call.email === meera.email));
  const [fu1Draft] = await db.select().from(outreachEmailDrafts).where(and(eq(outreachEmailDrafts.leadId, meeraLead.id), eq(outreachEmailDrafts.step, 2)));
  const fu1Versions = (fu1Draft?.agentOutput as { writer?: string; versions?: { strategyRevision?: number; plan?: { id: string } | null } } | null);
  check("the FU1 draft records its writer and what it was written from", fu1Draft?.agent === "v2FollowUp" && fu1Versions?.writer === "v2FollowUp"
    && typeof fu1Versions?.versions?.strategyRevision === "number" && fu1Versions?.versions?.plan?.id === research?.id, fu1Versions?.versions);

  // --- FU2–FU4: each written once when due, from the emails sent; FU4 ends the sequence (F01, F04). ---
  for (const stage of [2, 3, 4]) {
    const rows = await db.select().from(outreachEmails).where(eq(outreachEmails.leadId, meeraLead.id));
    for (const row of rows) {
      await db.update(outreachEmails).set({ sentAt: new Date(Date.now() - (60 - row.stepNumber * 10) * 86_400_000) }).where(eq(outreachEmails.id, row.id));
    }
    await db.update(outreachLeads).set({ nextSendAt: new Date(Date.now() - 60_000) }).where(eq(outreachLeads.id, meeraLead.id));
    await tick();
    check(`FU${stage} went out once, written by one Follow-up writer run`, sent.filter((email) => email.to === meera.email).length === stage + 1
      && meeraFollowUps().length === stage, { sends: sent.filter((email) => email.to === meera.email).length, runs: meeraFollowUps().length });
  }
  const meeraAll = sent.filter((email) => email.to === meera.email);
  check("every follow-up is on the first email's thread with one \"Re:\"", meeraAll.slice(1).every((email) => email.subject === `Re: ${meeraAll[0]!.subject}`
    && email.threadId === firstThreadId), meeraAll.map((email) => email.subject));
  check("FU4 is a final note with no question", /last note/i.test(meeraAll[4]?.text ?? "") && !(meeraAll[4]?.text ?? "").split("All the best,")[0]!.includes("?"), meeraAll[4]?.text.slice(0, 200));
  const finished = await leadOf(corporate.id, meera.id);
  check("FU4 sent completes the sequence; nothing more is due", finished.sequenceStatus === "sequence_completed" && finished.nextSendAt === null,
    { status: finished.sequenceStatus, next: finished.nextSendAt });
  await tick();
  check("a later tick neither writes nor sends", sent.filter((email) => email.to === meera.email).length === 5 && meeraFollowUps().length === 4);

  // --- Event: past window is a review, never a catch-up; a missing date holds; an upcoming one waits. ---
  const event = (name: string, start: string | null) => ({ ...defaultContext("event", "UTC"), eventName: name, eventStart: start, eventEnd: start,
    primaryOffering: "Operator training", objective: "Meet at the event" });
  const ishaanEvent = await launch("Past expo", event("Past Expo", day(-1)), [ishaan]);
  await tick();
  const pastLead = await leadOf(ishaanEvent.id, ishaan.id);
  check("an event that has started holds stage 0 as schedule_missed and sends nothing", pastLead.holdReason === "schedule_missed" && !sent.some((email) => email.to === ishaan.email),
    pastLead.holdReason);
  await setCampaignStatus(ishaanEvent.id, "paused");

  const [noDate] = [await person("Noor")];
  const undated = await launch("Undated expo", event("Undated Expo", null), [noDate]);
  await tick();
  check("an event with no date holds as date_missing", (await leadOf(undated.id, noDate.id)).holdReason === "date_missing");

  const soon = await person("Sana");
  const upcoming = await launch("Upcoming expo", event("Upcoming Expo", day(40)), [soon]);
  await tick();
  const waiting = await leadOf(upcoming.id, soon.id);
  check("an event 40 days away parks the first touch until its planned day (start − 21 days)", waiting.holdReason === null && waiting.currentStep === 0
    && waiting.nextSendAt?.toISOString().slice(0, 10) === day(19) && !sent.some((email) => email.to === soon.email), waiting.nextSendAt);
  const [queued] = await db.select().from(outreachMailboxQueue).where(eq(outreachMailboxQueue.leadId, waiting.id));
  await buildMailboxQueues({ organizationIds: [orgId] });
  const [requeued] = await db.select().from(outreachMailboxQueue).where(eq(outreachMailboxQueue.leadId, waiting.id));
  check("a parked V2 lead is not queued again before its day", !queued && !requeued);

  // --- Late enrollment: stages 0 and 1 are both overdue; one goes out, the next waits the minimum gap. ---
  const late = await person("Zara");
  const lateEvent = await launch("Late expo", { ...event("Late Expo", day(10)), minGapHours: 48 }, [late]);
  await tick();
  await tick();
  const lateLead = await leadOf(lateEvent.id, late.id);
  const lateSends = sent.filter((email) => email.to === late.email);
  check("no catch-up burst: one overdue stage sends, the next waits for the minimum gap", lateSends.length === 1 && lateLead.currentStep === 1
    && (lateLead.nextSendAt?.getTime() ?? 0) >= Date.now() + 47 * 3_600_000, { sends: lateSends.length, next: lateLead.nextSendAt });
  await setCampaignStatus(lateEvent.id, "paused");

  // --- A person's edit of a live V2 draft is re-checked. ---
  const editable = await person("Rhea");
  const manual = await createCampaign({ name: "Manual corporate", ai: { mode: "manual" },
    context: { ...defaultContext("corporate", "UTC"), primaryOffering: "Operator training", objective: "Introduce" } });
  const savedManual = await saveCampaignIntelligence(manual.id, 0, { mode: "manual", brief, steps: manual.intelligence!.steps });
  await approveCampaignIntelligence(manual.id, savedManual.revision, userId);
  await addPeopleToEmailCampaign(manual.id, [editable.id]);
  await updateCampaignMailboxes(manual.id, [gmail!.id]);
  const rheaLead = await leadOf(manual.id, editable.id);
  const { generatePersonalized } = await import("@/lib/outreach/intelligence/personalization");
  const context = await personalizationContext(manual.id, rheaLead.id, 1);
  const written = await generatePersonalized(context, "all", "Northwind Learning", AbortSignal.timeout(20_000));
  check("manual mode writes a ready draft that waits for approval (the First-touch writer)", written.status === "ready" && Boolean(written.agentOutput)
    && calls.at(-1)?.agent === "v2FirstTouch", { status: written.status, agent: calls.at(-1)?.agent });
  const fresh = await personalizationContext(manual.id, rheaLead.id, 1);
  await rejects("an edit that drops the footer is refused", () => savePersonalized(fresh, { subject: written.subject, body: written.body.replace("Reply stop to end follow-ups.", "") }, [], true, userId), /exactly once/);
  const edited = await savePersonalized(fresh, { subject: written.subject, body: written.body.replace("Would a short conversation about this be useful?", "Is this worth ten minutes?") }, [], true, userId);
  const stale = (edited.agentOutput as { edited?: { staleExcerpts?: string[] } })?.edited?.staleExcerpts ?? [];
  check("an edit that removes a technique's excerpt marks it stale", edited.status === "ready" && stale.includes("16"), { status: edited.status, stale });
  await rejects("a part regeneration of a V2 email is refused", () => generatePersonalized(fresh, "subject", "Northwind Learning", AbortSignal.timeout(5_000)), /written whole/);

  foreignLead = meeraLead.id;
  foreignCampaign = corporate.id;
});

// --- Tenancy: another organization sees none of it. ---
await runInOrganization(otherId, async () => {
  await rejects("another organization cannot open the enrollment", () => personalizationContext(foreignCampaign, foreignLead, 1), /unavailable/);
  const visible = await db.select().from(outreachEmailDrafts).where(sql`${outreachEmailDrafts.organizationId} = ${otherId}`);
  check("another organization has no drafts", visible.length === 0);
});

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);

/**
 * Review & Launch for an Emailit campaign, end to end on a disposable local
 * database, with the model and Emailit stubbed (no other network call):
 *
 *   DATABASE_SSL=disable DATABASE_URL=postgres://…@127.0.0.1:…/<throwaway> \
 *     bun run --conditions=react-server scripts/e2e/emailit-launch.ts
 *
 * 1. The gate (reviewCampaign, the same function "Start sending" runs) asks
 *    for what the campaign's provider needs, one problem at a time: no
 *    sender chosen (not "Connect Google Workspace"), the live agents by name
 *    (never the preview-only Sequence writer), Emailit's key and domain
 *    (asked live), the signed webhook, recipient permission, test mode and
 *    the public HTTPS address. Choosing Emailit keeps the approved strategy
 *    approved.
 * 2. Automatic mode starts with no email written ahead; each first email is
 *    written by the First-touch writer when due and sent once through
 *    Emailit, and more scheduler ticks send nothing twice.
 * 3. Emailit's delivered / bounced / complained / failed events land as
 *    separate statuses; bounce and complaint suppress, failed stops the lead;
 *    a reply through Emailit's inbound webhook path stops the sequence.
 * 4. Test mode refuses a real-looking recipient before any provider call.
 */
import { createHmac, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { firstTouchOutput, followUpOutput, openRouterStub, replyOutput, researchOutput, sequenceOutput } from "./v2/synthetic";

const url = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost", "::1"].includes(url.hostname)) throw new Error("Refusing to run against a non-local DATABASE_URL.");
const PUBLIC_URL = "https://agentsdr-test.example";
process.env.BETTER_AUTH_URL = PUBLIC_URL;
delete process.env.PAUSE_EMAIL_OUTBOUND;
delete process.env.OUTBOUND_TEST_MODE; // test mode on (not production), as on a developer's machine
delete process.env.OUTBOUND_TEST_RECIPIENTS;

const { db } = await import("@/lib/db");
const { runInOrganization } = await import("@/lib/tenancy/scope");
const { gridProviderCredentials, gridProviders } = await import("@/lib/grid/schema");
const { encryptIntegrationCredentials } = await import("@/lib/integrations/credentials");
const { saveByokSettings } = await import("@/lib/ai/byok");
const { approvePromptVersion, createPromptDraft, publishPromptVersion } = await import("@/lib/agent-prompts/store");
const { promptDraft, starterPrompt } = await import("@/lib/agent-prompts/config");
const { v2PackagePrompt } = await import("@/lib/agent-prompts/v2/agents");
const { approveOrganizationProfile } = await import("@/lib/organization-intelligence/store");
const { blankProfile } = await import("@/lib/organization-intelligence/profile");
const { createCampaign, getCampaign, setCampaignStatus } = await import("@/lib/outreach/campaigns");
const { approveCampaignIntelligence, saveCampaignIntelligence } = await import("@/lib/outreach/intelligence/strategy");
const { reviewCampaign } = await import("@/lib/outreach/intelligence/review");
const { addPeopleToEmailCampaign } = await import("@/lib/leads/campaignAssignments");
const { recordCampaignConsent, sequenceApproval } = await import("@/lib/outreach/emailit/campaign");
const { setCampaignEmailitConnection } = await import("@/lib/outreach/emailit/connections");
const { emailitConnections } = await import("@/lib/outreach/emailit/schema");
const { drainEmailitJobs, enqueueEmailitJobs } = await import("@/lib/outreach/emailit/worker");
const { sendEmailit } = await import("@/lib/outreach/emailit/api");
const { buildMailboxQueues } = await import("@/lib/outreach/buildQueue");
const { runSchedulerTick } = await import("@/lib/outreach/scheduler");
const { defaultContext } = await import("@/lib/outreach/v2/context");
const { emailDigest } = await import("@/lib/imported-leads/activity");
const { mailboxes, outreachEmailDrafts, outreachEmails, outreachLeads, suppressionList } = await import("@/lib/outreach/schema");
const { companies, people } = await import("@/lib/leads/schema");
const { leadResearch } = await import("@/lib/research/schema");
const { POST: webhook } = await import("@/app/api/outreach/webhooks/emailit/campaign/[id]/route");

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`);
  if (!ok) failures += 1;
}

// --- Outside services: the model (synthetic outputs) and Emailit (domains, sends, one inbound reply). ---
const modelCalls: { agent: string; email: string | null; mode: string }[] = [];
const model = openRouterStub((agent, record) => agent === "v2Research" ? researchOutput(record) : agent === "v2FirstTouch" ? firstTouchOutput(record)
  : agent === "v2FollowUp" ? followUpOutput(record) : agent === "v2Sequence" ? sequenceOutput(record) : replyOutput(record, "draft"),
(agent, record) => modelCalls.push({ agent, email: record.person.email, mode: record.context.mode }));
const emailit = { domain: "verified" as "verified" | "pending" | "unauthorized", sends: [] as { to: string; subject: string; key: string | null }[],
  inbound: new Map<string, object>(), calls: 0 };
globalThis.fetch = Object.assign(async (resource: RequestInfo | URL, init?: RequestInit) => {
  const address = String(resource instanceof Request ? resource.url : resource);
  if (address.startsWith("https://openrouter.ai")) return model(resource, init);
  if (!address.startsWith("https://api.emailit.com/v2/")) throw new Error(`unexpected network call to ${address.split("?")[0]}`);
  emailit.calls += 1;
  if (emailit.domain === "unauthorized") return new Response(null, { status: 401 });
  const path = address.slice("https://api.emailit.com/v2/".length);
  if (path.startsWith("domains?")) {
    const name = new URL(address).searchParams.get("name.exact");
    return Response.json({ data: [{ name, verification_status: emailit.domain }] });
  }
  if (path === "emails" && init?.method === "POST") {
    const body = JSON.parse(String(init.body)) as { to: string | string[]; subject: string };
    emailit.sends.push({ to: [body.to].flat()[0]!, subject: body.subject, key: new Headers(init.headers).get("idempotency-key") });
    return Response.json({ id: `em_${emailit.sends.length}_${run}`, message_id: `<em${emailit.sends.length}-${run}@emailit.test>`, status: "accepted" });
  }
  const inbound = emailit.inbound.get(path.replace(/^emails\//, ""));
  if (inbound) return Response.json(inbound);
  return Response.json({ data: [] });
}, { preconnect: globalThis.fetch.preconnect });

const run = randomUUID().slice(0, 8);
const allDays = { timezone: "UTC", days: Object.fromEntries(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
  .map((day) => [day, { enabled: true, from: "00:00", to: "23:59" }])) } as never;
const orgId = randomUUID();
const userId = randomUUID();
await db.execute(sql`insert into organizations (id, name, slug, created_at) values (${orgId}::uuid, 'Lakeside Skills', ${`elx-${orgId.slice(0, 8)}`}, now())`);
await db.execute(sql`insert into users (id, name, email, email_verified, created_at, updated_at) values (${userId}, 'Operator', ${`op-${orgId.slice(0, 8)}@example.test`}, true, now(), now())`);

const publish = async (agent: "research" | "v2Research" | "v2Sequence" | "v2FirstTouch" | "v2FollowUp") => {
  const draft = agent === "research" ? starterPrompt(agent) : { ...v2PackagePrompt(agent, "Lakeside Skills"), summary: "launch e2e" };
  await createPromptDraft(agent, 0, promptDraft.parse({ ...draft, summary: "launch e2e" }), userId);
  await approvePromptVersion(agent, 1, userId);
  await publishPromptVersion(agent, 1, userId);
};
const ids = (review: { checks: { id: string }[] }) => review.checks.map((check) => check.id);
const signed = (secret: string, body: string) => {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return { "X-Emailit-Timestamp": timestamp, "X-Emailit-Signature": createHmac("sha256", secret).update(timestamp + ".").update(body).digest("hex"), "Content-Type": "application/json" };
};

await runInOrganization(orgId, async () => {
  await approveOrganizationProfile(blankProfile("Lakeside Skills"), 0, userId);
  const [connection] = await db.insert(gridProviders).values({ organizationId: orgId, key: "ai-openrouter-fixture", name: "Fixture", enabled: true,
    config: { aiProviderKey: "openrouter", verification: { status: "verified" } } }).returning();
  await db.insert(gridProviderCredentials).values({ providerId: connection!.id, encryptedPayload: encryptIntegrationCredentials({ apiKey: "fixture-key" }) });
  await saveByokSettings({ connectionId: connection!.id, providers: ["openrouter"], modelsByProvider: { openrouter: ["fixture/model"] },
    defaultModel: { provider: "openrouter", modelId: "fixture/model" }, transcriptionModel: null, byokOnlyConfirmed: false });
  // Only the email plan and the preview-only Sequence writer are published at first.
  await publish("v2Research");
  await publish("v2Sequence");

  const SENDER = `team-${run}@lakeside.test`;
  const INBOUND = `in-${run}.lakeside.test`;
  const [box] = await db.insert(mailboxes).values({ organizationId: orgId, provider: "emailit", status: "connected", emailAddress: SENDER,
    workingHours: allDays, dailySendLimit: 30 }).returning();
  await db.insert(emailitConnections).values({ mailboxId: box!.id, name: "E2E", inboundDomain: INBOUND,
    encryptedCredentials: encryptIntegrationCredentials({ apiKey: `key-${run}` }), apiVerified: true, sendingVerified: true, dnsVerified: true });

  const person = async (first: string, domain: string) => {
    const email = `${first.toLowerCase()}-${run}@${domain}`;
    const [company] = await db.insert(companies).values({ organizationId: orgId, name: `${first} Industries`, domain: `${first.toLowerCase()}-${run}.test`, source: "manual" }).returning();
    const [row] = await db.insert(people).values({ organizationId: orgId, source: "fixture", email, firstName: first, lastName: "Example",
      fullName: `${first} Example`, title: "Plant Manager", companyId: company!.id }).returning();
    await db.insert(leadResearch).values({ organizationId: orgId, subjectKey: `person:${row!.id}`, personId: row!.id, origin: "agent", status: "complete",
      facts: [{ id: "fact-line", text: `${first}'s plant added a second line.`, sources: [], grounded: true }], verification: "verified", digest: `d-${row!.id}`,
      emailDigest: emailDigest(email), emailStatus: "Verified", researchedAt: new Date(), expiresAt: new Date(Date.now() + 30 * 86_400_000) });
    return row!;
  };
  // Three on a reserved test domain (always allowed in test mode) and one real-looking address.
  const who = { anika: await person("Anika", "fabrikam.test"), bruno: await person("Bruno", "fabrikam.test"),
    chen: await person("Chen", "fabrikam.test"), dana: await person("Dana", "realcustomer.com") };

  const brief = { objective: "Introduce the programme", audience: "Plant managers", positioning: "Practical training", claims: "Only approved facts", instructions: "" };
  const campaign = await createCampaign({ name: `Corporate ${run}`, ai: { mode: "automatic" },
    context: { ...defaultContext("corporate", "UTC"), primaryOffering: "Line-lead training", objective: "Introduce the programme" } as never });
  const saved = await saveCampaignIntelligence(campaign.id, 0, { mode: "automatic", brief, steps: campaign.intelligence!.steps });
  await approveCampaignIntelligence(campaign.id, saved.revision, userId);
  await addPeopleToEmailCampaign(campaign.id, Object.values(who).map((row) => row.id));

  // --- 1. The gate, provider by provider ---
  let review = await reviewCampaign(campaign.id);
  check("no sender chosen: asks to choose one, never 'Connect Google Workspace'", ids(review).includes("sender-none")
    && !review.checks.some((item) => /google workspace integration|connect google/i.test(item.message)), review.checks);
  const agents = review.checks.find((item) => item.id === "agents")?.message ?? "";
  check("the live agents are named; the preview-only Sequence writer and the Reply agent are not required",
    /Lead research report/.test(agents) && /First-touch writer/.test(agents) && /Follow-up writer/.test(agents) && !/Sequence writer|reply/i.test(agents), agents);

  await setCampaignEmailitConnection(campaign.id, box!.id);
  const chosen = (await getCampaign(campaign.id))!;
  check("choosing Emailit keeps the approved strategy approved (the Emailit approval is stamped)", chosen.emailitApproval === sequenceApproval(chosen));
  review = await reviewCampaign(campaign.id);
  check("with Emailit: no Google Workspace check at all", !review.checks.some((item) => /google/i.test(item.message)) && review.provider === "emailit", review.checks);
  check("with Emailit: the missing signed webhook is a Replies blocker", review.checks.some((item) => item.id === "emailit-webhook" && item.group === "Replies"));
  check("daily capacity is the Emailit sender's limit", review.forecast.perDay === 30, review.forecast);

  emailit.domain = "unauthorized";
  check("a rejected API key is named (asked live)", ids(await reviewCampaign(campaign.id)).includes("emailit-key"));
  emailit.domain = "pending";
  check("an unverified sending domain is named (asked live)", ids(await reviewCampaign(campaign.id)).includes("emailit-domain"));
  emailit.domain = "verified";
  check("a verified domain clears it again", !ids(await reviewCampaign(campaign.id)).some((id) => id.startsWith("emailit-domain") || id === "emailit-key"));

  for (const agent of ["research", "v2FirstTouch", "v2FollowUp"] as const) await publish(agent);
  check("publishing the three live agents clears the AI check", !ids(await reviewCampaign(campaign.id)).includes("agents"));

  review = await reviewCampaign(campaign.id);
  check("no recorded permission: a Recipients blocker that points to the Audience step", review.checks.some((item) => item.id === "recipients"
    && item.fix !== undefined && "step" in item.fix && item.fix.step === "audience"), review.checks.find((item) => item.id === "recipients"));
  const recorded = await recordCampaignConsent(campaign.id, "Opted in at the Plant Expo stand, Dec 2026", userId);
  check("Record permission records one statement for each lead without one", recorded === 4, recorded);
  check("a second run records nothing new", (await recordCampaignConsent(campaign.id, "Opted in at the Plant Expo stand, Dec 2026", userId)) === 0);

  const secret = `whsec_${run}`;
  await db.update(emailitConnections).set({ webhookId: `wh_${run}`, encryptedCredentials: encryptIntegrationCredentials({ apiKey: `key-${run}`, signingSecret: secret }) })
    .where(eq(emailitConnections.mailboxId, box!.id));
  check("a saved webhook that never delivered asks for its test event", (await reviewCampaign(campaign.id)).checks.find((item) => item.id === "emailit-webhook")?.message.includes("test event") === true);
  const testEvent = JSON.stringify([{ event_id: `evt_test_${run}`, type: "email.delivered", data: { object: { email_id: "em_test" } } }]);
  const forged = await webhook(new Request(`${PUBLIC_URL}/x`, { method: "POST", body: testEvent, headers: signed("wrong-secret", testEvent) }), { params: Promise.resolve({ id: box!.id }) });
  check("a webhook with a wrong signature is refused (401)", forged.status === 401, forged.status);
  const real = await webhook(new Request(`${PUBLIC_URL}/x`, { method: "POST", body: testEvent, headers: signed(secret, testEvent) }), { params: Promise.resolve({ id: box!.id }) });
  check("Emailit's signed test event is accepted (204)", real.status === 204, real.status);

  review = await reviewCampaign(campaign.id);
  check("test mode: the real-looking recipient blocks starting, the .test ones do not", ids(review).join() === "test-mode", review.checks);
  process.env.OUTBOUND_TEST_RECIPIENTS = `dana-${run}@realcustomer.com`;
  delete process.env.BETTER_AUTH_URL;
  check("no public HTTPS address: unsubscribe links block starting", ids(await reviewCampaign(campaign.id)).includes("public-url"));
  process.env.BETTER_AUTH_URL = PUBLIC_URL;
  review = await reviewCampaign(campaign.id);
  check("everything in place: no blocker, 4 ready, nothing written ahead", review.blockers.length === 0 && review.ready === 4, { checks: review.checks, ready: review.ready });
  const ahead = await db.select({ id: outreachEmailDrafts.id }).from(outreachEmailDrafts).where(and(eq(outreachEmailDrafts.campaignId, campaign.id), sql`${outreachEmailDrafts.step} >= 1`));
  check("starting needs no email generated in advance", ahead.length === 0, ahead.length);

  // --- 2. Automatic sending ---
  check("the campaign starts", await setCampaignStatus(campaign.id, "active", (await getCampaign(campaign.id))!));
  for (let i = 0; i < 4 && emailit.sends.length < 4; i += 1) {
    await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, box!.id));
    await buildMailboxQueues({ organizationIds: [orgId] });
    for (let j = 0; j < 10; j += 1) {
      await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, box!.id));
      await runSchedulerTick();
    }
  }
  const firstTouch = modelCalls.filter((call) => call.agent === "v2FirstTouch" && call.mode === "live");
  check("each first email was written live by the First-touch writer, with no approval and no Sequence writer",
    firstTouch.length === 4 && !modelCalls.some((call) => call.agent === "v2Sequence"), modelCalls.map((call) => call.agent));
  check("one email sent to each of the four leads", emailit.sends.length === 4 && new Set(emailit.sends.map((send) => send.to)).size === 4, emailit.sends.map((send) => send.to));
  check("every send carried its own idempotency key", emailit.sends.every((send) => send.key) && new Set(emailit.sends.map((send) => send.key)).size === 4);
  for (let j = 0; j < 6; j += 1) {
    await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, box!.id));
    await runSchedulerTick();
  }
  check("more scheduler ticks send nothing twice", emailit.sends.length === 4, emailit.sends.length);

  // --- 3. Delivery events and a reply ---
  const leadOf = async (personId: string) => (await db.select().from(outreachLeads).where(and(eq(outreachLeads.campaignId, campaign.id), eq(outreachLeads.personId, personId))))[0]!;
  const sentTo = async (personId: string) => (await db.select().from(outreachEmails).where(and(eq(outreachEmails.leadId, (await leadOf(personId)).id), eq(outreachEmails.status, "sent"))))[0]!;
  const events = [["anika", "email.delivered"], ["bruno", "email.bounced"], ["chen", "email.complained"], ["dana", "email.failed"]] as const;
  for (const [name, type] of events) {
    const row = await sentTo(who[name].id);
    await enqueueEmailitJobs([{ mailboxId: box!.id, emailId: row.emailitMessageId!, status: type, key: `${type}:${row.id}`, eventId: `evt_${type}_${run}` }]);
  }
  await drainEmailitJobs(50);
  const status = async (name: keyof typeof who) => (await sentTo(who[name].id)).emailitStatus;
  check("accepted, then delivered / bounced / complained / failed are kept apart",
    (await status("anika")) === "delivered" && (await status("bruno")) === "bounced" && (await status("chen")) === "complained" && (await status("dana")) === "failed",
    { anika: await status("anika"), bruno: await status("bruno"), chen: await status("chen"), dana: await status("dana") });
  const suppressed = await db.select({ email: suppressionList.email }).from(suppressionList).where(sql`${suppressionList.organizationId} = ${orgId}::uuid`);
  check("bounce and complaint suppress the address", [who.bruno.email, who.chen.email].every((email) => suppressed.some((row) => row.email.toLowerCase() === email!.toLowerCase())), suppressed);
  check("a failed send stops that lead", (await leadOf(who.dana.id)).sequenceStatus === "failed", (await leadOf(who.dana.id)).sequenceStatus);

  const anikaLead = await leadOf(who.anika.id);
  const inboundId = `em_in_${run}`;
  emailit.inbound.set(inboundId, { id: inboundId, type: "inbound", status: "received", from: who.anika.email, to: [`reply+${anikaLead.id}@${INBOUND}`],
    message_id: `<reply-${run}@fabrikam.test>`, subject: `Re: ${emailit.sends.find((send) => send.to === who.anika.email)!.subject}`, created_at: new Date().toISOString(),
    headers: { "In-Reply-To": (await sentTo(who.anika.id)).messageId ?? "" }, body: { text: "Interesting. How long does the programme take?" } });
  await enqueueEmailitJobs([{ mailboxId: box!.id, emailId: inboundId, status: "email.received", key: `received:${inboundId}` }]);
  await drainEmailitJobs(50);
  check("a reply through Emailit's inbound path stops that lead's follow-ups", (await leadOf(who.anika.id)).sequenceStatus === "reply_received", (await leadOf(who.anika.id)).sequenceStatus);
  const before = emailit.sends.length;
  await db.update(outreachLeads).set({ nextSendAt: new Date() }).where(eq(outreachLeads.campaignId, campaign.id));
  for (let j = 0; j < 6; j += 1) {
    await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, box!.id));
    await runSchedulerTick();
  }
  check("no follow-up goes to the replied, bounced, complained or failed leads", emailit.sends.length === before, emailit.sends.slice(before).map((send) => send.to));

  // --- 4. Test mode at the provider ---
  delete process.env.OUTBOUND_TEST_RECIPIENTS;
  const calls = emailit.calls;
  const refused = await sendEmailit(`key-${run}`, { from: SENDER, to: ["ceo@realcustomer.org"], subject: "x", text: "x", replyTo: `reply@${INBOUND}`, sendId: randomUUID() } as never)
    .then(() => null, (error: Error) => error);
  check("test mode refuses a real-looking recipient before calling Emailit", Boolean(refused) && emailit.calls === calls, refused?.message);
});

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);

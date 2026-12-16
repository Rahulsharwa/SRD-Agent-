/**
 * The minimum time between campaign emails to one person (Sending rule
 * `followUpMinGapHours`, default 24 h) holds for a campaign whose sequence
 * says to wait 0 days — the "Context test" case, where five steps went out to
 * each lead on one day.
 *
 *   DATABASE_SSL=disable DATABASE_URL=postgres://…@127.0.0.1:…/<throwaway> \
 *     bun run --conditions=react-server scripts/e2e/follow-up-min-gap.ts
 *
 * Plain (non-V2) campaign, fake Gmail sender, disposable local database only.
 *   1. After the first email, the next step is planned no sooner than 24 h later.
 *   2. A lead already marked due (planned before the rule existed) is not sent
 *      a follow-up: the send tick checks the last email actually sent and moves
 *      the lead to the earliest allowed time.
 *   3. Once 24 h have passed, the follow-up goes out, and the step after it is
 *      again planned 24 h on.
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}
for (const name of ["PAUSE_EMAIL_OUTBOUND", "PEOPLE_MIGRATION_MODE", "OUTREACH_SAME_DAY_REFRESH"]) process.env[name] = "false";

const { db } = await import("@/lib/db");
const { organizations } = await import("@/lib/auth/schema");
const { gridProviders, gridProviderCredentials } = await import("@/lib/grid/schema");
const { encryptIntegrationCredentials } = await import("@/lib/integrations/credentials");
const { mailboxes, outreachCampaigns, outreachLeads, outreachEmails } = await import("@/lib/outreach/schema");
const { buildMailboxQueues } = await import("@/lib/outreach/buildQueue");
const { runSchedulerTick } = await import("@/lib/outreach/scheduler");
const { importRowsForCampaign } = await import("@/lib/outreach/leadImport");
const { runInOrganization } = await import("@/lib/tenancy/scope");
type SendEmail = typeof import("@/lib/outreach/gmail").sendEmail;

const token = crypto.randomUUID().slice(0, 8);
const HOUR = 3_600_000;
const ALWAYS = {
  timezone: "UTC",
  days: Object.fromEntries(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((day) => [day, { enabled: true, from: "00:00", to: "23:59" }])),
};
const SEQUENCE = [
  { stepNumber: 1, subject: "Hello {{firstName}}", body: "First email for {{firstName}}", waitDays: 0 },
  { stepNumber: 2, subject: "", body: "Follow-up one for {{firstName}}", waitDays: 0 },
  { stepNumber: 3, subject: "", body: "Follow-up two for {{firstName}}", waitDays: 0 },
];

let passed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  assert(ok, `${name}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const [org] = await db.insert(organizations).values({ name: `Min gap e2e ${token}`, slug: `min-gap-e2e-${token}` }).returning();
const [provider] = await db.insert(gridProviders).values({ organizationId: org!.id, key: "platform-google", name: "google", enabled: true }).returning();
await db.insert(gridProviderCredentials).values({ providerId: provider!.id, encryptedPayload: encryptIntegrationCredentials({ serviceAccountJson: "{}", adminEmail: "admin@e2e.test" }) });

await runInOrganization(org!.id, async () => {
  const sent: { to: string; text: string }[] = [];
  const fakeSend: SendEmail = async (input) => {
    sent.push({ to: input.to[0]!, text: input.text });
    return { id: `gmail-${crypto.randomUUID()}`, messageId: `<${crypto.randomUUID()}@e2e.test>`, threadId: `thread-${token}` } as Awaited<ReturnType<SendEmail>>;
  };
  const [mailbox] = await db.insert(mailboxes).values({ organizationId: org!.id, emailAddress: `gap-${token}@send.test`, status: "connected", dailySendLimit: 50, workingHours: ALWAYS as never }).returning();
  const [campaign] = await db.insert(outreachCampaigns).values({ organizationId: org!.id, name: `Zero-wait ${token}`, status: "active", sequence: SEQUENCE, mailboxIds: [mailbox!.id] }).returning();
  const outcome = await importRowsForCampaign(campaign!.id, [{ email: `gap-${token}@lead.test`, firstName: "Gita", lastName: null, linkedinUrl: null, title: null, company: null, domain: null, companyLinkedinUrl: null, customFields: {} }],
    { source: "api", filename: null, mapping: {} });
  assert(outcome);
  const [lead] = await db.select().from(outreachLeads).where(eq(outreachLeads.campaignId, campaign!.id));
  assert(lead);

  const pass = async () => {
    await buildMailboxQueues({ organizationIds: [org!.id] });
    for (let i = 0; i < 4; i += 1) {
      await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, mailbox!.id));
      await runSchedulerTick({ send: fakeSend, now: new Date() });
    }
  };
  const current = async () => (await db.select().from(outreachLeads).where(eq(outreachLeads.id, lead.id)))[0]!;
  const sentRows = () => db.select().from(outreachEmails).where(and(eq(outreachEmails.leadId, lead.id), eq(outreachEmails.status, "sent")));

  await pass();
  let row = await current();
  const [first] = await sentRows();
  check("the first email went out once", sent.length === 1 && row.currentStep === 1, { sent: sent.length, step: row.currentStep });
  check("a 0-day wait still plans the next step 24 h after the first email", Boolean(first?.sentAt && row.nextSendAt
    && row.nextSendAt.getTime() >= first.sentAt.getTime() + 24 * HOUR - 1000), { sentAt: first?.sentAt, next: row.nextSendAt });

  // A lead planned before the rule existed: due now, 0 h after its last email.
  await db.update(outreachLeads).set({ nextSendAt: new Date(Date.now() - 60_000) }).where(eq(outreachLeads.id, lead.id));
  await pass();
  row = await current();
  check("a lead marked due too soon is not sent a follow-up", sent.length === 1 && row.currentStep === 1, { sent: sent.length });
  check("the send tick moves it to 24 h after the last email", Boolean(first?.sentAt && row.nextSendAt
    && Math.abs(row.nextSendAt.getTime() - (first.sentAt.getTime() + 24 * HOUR)) < 1000), { next: row.nextSendAt });

  // A day passes.
  await db.update(outreachEmails).set({ sentAt: new Date(Date.now() - 25 * HOUR) }).where(eq(outreachEmails.leadId, lead.id));
  await db.update(outreachLeads).set({ nextSendAt: new Date(Date.now() - 60_000) }).where(eq(outreachLeads.id, lead.id));
  await pass();
  row = await current();
  const rows = await sentRows();
  const second = rows.find((email) => email.stepNumber === 2);
  check("after 24 h the follow-up goes out, once", sent.length === 2 && row.currentStep === 2 && rows.length === 2, { sent: sent.length, step: row.currentStep });
  check("and the step after it is planned 24 h later again", Boolean(second?.sentAt && row.nextSendAt
    && row.nextSendAt.getTime() >= second.sentAt.getTime() + 24 * HOUR - 1000), { next: row.nextSendAt });
});

console.log(`\nfollow-up-min-gap: ${passed} checks passed`);
process.exit(0);

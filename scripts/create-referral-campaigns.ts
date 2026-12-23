/**
 * Creates the standing email "Referral" campaign that a referral's "Start
 * outreach" enrolls the referred person into (the referral card pre-selects a
 * campaign whose name says "referral"; src/lib/crm/referrals.ts). It is Urgent
 * priority, so every mailbox works a referral before any other campaign and
 * it starts the same day (src/lib/campaigns/priority.ts). (A LinkedIn twin was
 * created here too until LinkedIn was retired; docs/cleanup-plan.md.)
 *
 * It is created as a draft: read the copy, edit it if you like, then press
 * Launch on the campaign's page. Until then the referral card says the
 * campaign is not running.
 *
 * The copy uses the referral merge fields with fallbacks, so it reads right
 * when the referrer asked not to be named: {{referrerFirstName|A colleague}},
 * {{referrerBrand|your team}} (src/lib/crm/referralRules.ts).
 *
 * Run: bun run --conditions=react-server scripts/create-referral-campaigns.ts --org <id> [--apply]
 * Without --apply it prints what it would do. Re-runnable: a campaign that
 * already exists by name keeps its copy, status and senders; only a priority
 * other than Urgent is raised.
 */
import { and, eq, sql } from "drizzle-orm";
import { db } from "../src/lib/db";
import { outreachCampaigns, type SequenceStep } from "../src/lib/outreach/schema";
import { inOrg, runInOrganization } from "../src/lib/tenancy/scope";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const orgIndex = args.indexOf("--org");
const organizationId = orgIndex >= 0 ? args[orgIndex + 1] : undefined;
if (!organizationId) {
  console.error("Usage: --org <organization id> [--apply]");
  process.exit(1);
}

const NAME = "Referral";

const EMAIL_SEQUENCE: SequenceStep[] = [
  {
    stepNumber: 1,
    waitDays: 0,
    subject: "{{referrerFirstName|Your colleague}} suggested I reach out",
    body: [
      "Hi {{firstName|there}},",
      "",
      "{{referrerFirstName|A colleague of yours}} mentioned you're the right person to talk to about the ads and product pages at {{referrerBrand|your company}}.",
      "",
      "Quick context: we give each Meta ad its own version of the product page, leading with what that ad promised. Same product, same link, your ads untouched. A few minutes to set up, no dev needed. Supply6 and d'you already run this.",
      "",
      "Worth a 2 min before/after video?",
      "",
      "%signature%",
    ].join("\n"),
  },
  {
    stepNumber: 2,
    waitDays: 2,
    subject: "",
    body: [
      "{{firstName|Hi}} - here's the 2 min walkthrough: https://youtu.be/U_1fIKtMgdc",
      "",
      "One ad, the page it used to land on, and the page rebuilt to match it.",
      "",
      "Is that something your team is already looking at for {{referrerBrand|the brand}}?",
      "",
      "%signature%",
    ].join("\n"),
  },
  {
    stepNumber: 3,
    waitDays: 3,
    subject: "",
    body: [
      "{{firstName|Hi}} - last note from me.",
      "",
      "If this sits with someone else on your team, mind pointing me their way? And if the timing is off, no problem at all.",
      "",
      "%signature%",
    ].join("\n"),
  },
];


function checkCopy() {
  if (!EMAIL_SEQUENCE[0].subject.trim() || EMAIL_SEQUENCE.some((step) => !step.body.trim())) throw new Error("Email sequence is incomplete");
}

async function run() {
  checkCopy();
  const [email] = await db.select({ id: outreachCampaigns.id, status: outreachCampaigns.status, priority: outreachCampaigns.priority })
    .from(outreachCampaigns)
    .where(and(inOrg(outreachCampaigns), sql`lower(${outreachCampaigns.name}) = lower(${NAME})`))
    .limit(1);
  if (email) {
    console.log(`Email "${NAME}" exists (${email.status}, ${email.priority}).${email.priority === "urgent" ? "" : " Raising it to Urgent."}`);
    if (apply && email.priority !== "urgent") {
      await db.update(outreachCampaigns).set({ priority: "urgent", updatedAt: new Date() }).where(and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, email.id)));
    }
  } else {
    console.log(`Email "${NAME}": creating as a draft, Urgent, all connected mailboxes, ${EMAIL_SEQUENCE.length} steps.`);
    if (apply) {
      const [row] = await db.insert(outreachCampaigns).values({
        organizationId: organizationId!,
        name: NAME,
        status: "draft",
        priority: "urgent",
        sequence: EMAIL_SEQUENCE,
        mailboxIds: null,
      }).returning({ id: outreachCampaigns.id });
      console.log(`  created ${row.id}`);
    }
  }

}

console.log(apply ? "APPLY" : "DRY RUN (add --apply to write)");
await runInOrganization(organizationId, run);
process.exit(0);

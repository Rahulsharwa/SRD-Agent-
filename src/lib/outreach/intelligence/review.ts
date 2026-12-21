import { enforceInferenceBudget, ApiBudgetExceeded } from "@/lib/api-usage/budgets";
import { hasPublicHttpsOrigin } from "./policy";
import { ImportedLeadError } from "@/lib/imported-leads/errors";
import "server-only";

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { people } from "@/lib/leads/schema";
import { crmPersonContactPolicies } from "@/lib/crm/schema";
import { apiUsageEvents } from "@/lib/api-usage/schema";
import { isPlatformConnected } from "@/lib/platform/credentials";
import { inOrg } from "@/lib/tenancy/scope";
import { publicAppUrl } from "@/lib/http/publicAppUrl";
import { outreachEmailDrafts, outreachLeads, suppressionList } from "../schema";
import { spread } from "./strategy";
import { getCampaign } from "../campaigns";
import { listMailboxes } from "../mailboxes";
import { assertEmailitCampaignReady, permittedEmailitRecipient } from "../emailit/campaign";
import { EmailitError } from "../emailit/api";
import { agentModelChoices, agentModelSettings } from "@/lib/agent-models/store";
import { getByokSettings } from "@/lib/ai/byok";
import { currentPublishedPrompt } from "@/lib/agent-prompts/store";
import { campaignAgents } from "./readiness";
import { isV2Campaign } from "../v2/version";
import { approvedOrganizationProfile } from "@/lib/organization-intelligence/store";
import { selectionKey } from "@/lib/ai/openrouter-types";
import { personalizationContext } from "./personalization";
import { IntelligenceError } from "./errors";

const EVIDENCE_EXACT = 60;

/** The agents that write this campaign's emails, published (readiness.ts: the email plan, Sequence writer and First-touch writer for V2). */
async function publishedWriters(campaign: NonNullable<Awaited<ReturnType<typeof getCampaign>>>) {
  const agents = campaignAgents({ v2: isV2Campaign(campaign), steps: campaign.intelligence!.steps.length });
  const published = await Promise.all(agents.map((agent) => currentPublishedPrompt(agent)));
  return published.every(Boolean);
}
const EVIDENCE_SAMPLE = 40;

export async function reviewCampaign(id: string) {
  const campaign = await getCampaign(id);
  if (!campaign?.intelligence) throw new IntelligenceError("Save a campaign strategy first.");
  const { intelligence } = campaign;
  const blockers: string[] = [];
  if (!intelligence.approvedAt) blockers.push("Approve the current strategy and sequence.");
  if (!hasPublicHttpsOrigin(publicAppUrl())) blockers.push("Set the app's public HTTPS address (BETTER_AUTH_URL) for unsubscribe links.");
  const [mailboxes, workspace, profile, outreach, followUp, rows, [usage]] = await Promise.all([
    listMailboxes(), campaign.emailitMailboxId ? false : isPlatformConnected("google"),
    approvedOrganizationProfile(), publishedWriters(campaign), true,
    db.select({ id: outreachLeads.id, permission: outreachLeads.emailitConsent, step: outreachLeads.currentStep,
      email: people.email, dnc: crmPersonContactPolicies.doNotContact,
      suppressed: sql<boolean>`exists (select 1 from ${suppressionList} where ${inOrg(suppressionList)}
        and lower(${suppressionList.email}) = lower(${people.email}))`,
    }).from(outreachLeads).innerJoin(people, and(inOrg(people), eq(outreachLeads.personId, people.id)))
      .leftJoin(crmPersonContactPolicies, eq(crmPersonContactPolicies.personId, people.id))
      .where(and(eq(outreachLeads.campaignId, id), inArray(outreachLeads.sequenceStatus, ["pending", "initial_sent", "in_follow_up"])))
      .orderBy(asc(outreachLeads.id)),
    db.select({ tokens: sql<number>`coalesce(sum(${apiUsageEvents.totalTokens}), 0)::double precision`,
      cost: sql<number>`coalesce(sum(coalesce(${apiUsageEvents.actualCost}, ${apiUsageEvents.estimatedCost})), 0)::double precision` })
      .from(apiUsageEvents).where(and(inOrg(apiUsageEvents), eq(apiUsageEvents.campaignId, id), eq(apiUsageEvents.provider, "openrouter"))),
  ]);
  if (!outreach || !followUp) blockers.push("Publish the agent prompts that write this campaign's emails.");
  if (!profile) blockers.push("Approve Organization Intelligence.");
  const selected = mailboxes.filter((mailbox) => mailbox.status === "connected" && (campaign.emailitMailboxId
    ? mailbox.id === campaign.emailitMailboxId : mailbox.provider === "gmail" && (!campaign.mailboxIds || campaign.mailboxIds.includes(mailbox.id))));
  if (!selected.some((mailbox) => mailbox.dailySendLimit > 0)) blockers.push("Select a connected sender with a positive daily limit.");
  if (!campaign.emailitMailboxId && !workspace) blockers.push("Connect Google Workspace.");
  if (campaign.emailitMailboxId) {
    try { await assertEmailitCampaignReady(campaign); }
    catch (error) {
      if (!(error instanceof EmailitError)) throw error;
      // The HTTPS address is already reported above, in the same words for every sender.
      if (!/https/i.test(error.message)) blockers.push(error.message);
    }
  }
  const exclusions = { invalid: 0, suppressed: 0, permission: 0, evidence: 0, approval: 0 };
  // Address, suppression and permission are checked for every lead; the
  // remaining check is the next step's draft. In manual mode that is an
  // approved current draft, read from the drafts table in one query. In
  // automatic mode the draft is written at send time, so lead evidence is
  // checked exactly for up to EVIDENCE_EXACT leads and estimated from an even
  // sample above that (reported as `estimated`).
  const candidates = rows.filter((row) => {
    if (!row.email || !z.email().safeParse(row.email).success) { exclusions.invalid += 1; return false; }
    if (row.dnc || row.suppressed) { exclusions.suppressed += 1; return false; }
    if (!permittedEmailitRecipient(row.permission, row.email)) { exclusions.permission += 1; return false; }
    return true;
  });
  let ready = 0;
  // Automatic mode: recipients whose emails will be written but wait for a person (unverified research, D3).
  let review = 0;
  let estimated = false;
  // A V2 campaign writes each email when it is due, then (manual mode) it waits in the approval
  // list: nothing needs approving before it starts, so it is counted like automatic mode.
  if (intelligence.mode === "manual" && !isV2Campaign(campaign)) {
    const approved = candidates.length ? new Set((await db.select({ leadId: outreachEmailDrafts.leadId, step: outreachEmailDrafts.step })
      .from(outreachEmailDrafts).where(and(inOrg(outreachEmailDrafts), eq(outreachEmailDrafts.campaignId, id),
        eq(outreachEmailDrafts.status, "approved"),
        sql`${outreachEmailDrafts.step} >= 1`, // step 0 is a V2 enrollment's research, never an email
        // The lead's own revision (plan §3.4): current, or the older one a lead mid-sequence keeps.
        sql`${outreachEmailDrafts.strategyRevision} = (select case when l.campaign_revision is not null and l.current_step > 0
          then l.campaign_revision else ${intelligence.revision} end from outreach_leads l where l.id = ${outreachEmailDrafts.leadId})`)))
      .map((draft) => `${draft.leadId}:${draft.step}`)) : new Set<string>();
    for (const row of candidates) {
      if (approved.has(`${row.id}:${row.step + 1}`)) ready += 1;
      else exclusions.approval += 1;
    }
  } else {
    const sample = candidates.length <= EVIDENCE_EXACT ? candidates : spread(candidates, EVIDENCE_SAMPLE);
    estimated = sample.length < candidates.length;
    let failing = 0;
    let unverified = 0;
    for (let offset = 0; offset < sample.length; offset += 8) {
      await Promise.all(sample.slice(offset, offset + 8).map(async (row) => {
        try {
          const context = await personalizationContext(id, row.id, row.step + 1);
          if (!context.eligible) failing += 1;
          // Unverified research is still written, then waits for a person (D3), unless this email is already approved.
          else if (!context.evidence.approvedResearch && context.draft?.status !== "approved") unverified += 1;
        } catch (error) {
          if (!(error instanceof IntelligenceError) && !(error instanceof ImportedLeadError)) throw error;
          failing += 1;
        }
      }));
    }
    exclusions.evidence = sample.length ? Math.round((failing / sample.length) * candidates.length) : 0;
    ready = candidates.length - exclusions.evidence;
    review = sample.length ? Math.round((unverified / sample.length) * candidates.length) : 0;
  }
  if (!ready) blockers.push(exclusions.approval ? "No lead's emails are approved yet." : exclusions.permission
    ? "No lead has recorded permission to be emailed." : "No recipients are ready: every lead is excluded below.");
  // Pricing only feeds the estimate: an unreachable model list (outage, revoked key) leaves it unknown instead of failing the review.
  const [modelSettings, shared, models] = await Promise.all([agentModelSettings("outreach"), getByokSettings(), agentModelChoices().catch(() => [])]);
  const preferred = modelSettings.primary ?? shared.defaultModel;
  const pricing = preferred ? models.find((model) => selectionKey({ provider: model.provider, modelId: model.id }) === selectionKey(preferred))?.pricing : null;
  const inputRate = Number(pricing?.prompt ?? NaN);
  const outputRate = Number(pricing?.completion ?? NaN);
  if (!preferred && intelligence.mode === "automatic") blockers.push(isV2Campaign(campaign) ? "Select a model for the email writers (Initial outreach) in Settings → AI models."
    : "Select an Initial Outreach model in Settings → AI models.");
  if (intelligence.mode === "automatic") {
    try {
      await enforceInferenceBudget("openrouter", "outreach");
      // A V2 campaign's emails (first touch, and for now its follow-ups) are written on the outreach budget.
      if (intelligence.steps.length > 1 && !isV2Campaign(campaign)) await enforceInferenceBudget("openrouter", "followUp");
    } catch (error) {
      if (!(error instanceof ApiBudgetExceeded)) throw error;
      blockers.push("The workspace AI budget blocks automatic generation.");
    }
  }
  const estimate = Number.isFinite(inputRate + outputRate) ? ready * intelligence.steps.length * (3500 * inputRate + 450 * outputRate) : null;
  const holds = await db.select({ reason: outreachLeads.holdReason, count: sql<number>`count(*)::int` }).from(outreachLeads)
    .where(and(eq(outreachLeads.campaignId, id), sql`${outreachLeads.holdReason} is not null`,
      inArray(outreachLeads.sequenceStatus, ["pending", "initial_sent", "in_follow_up"]))).groupBy(outreachLeads.holdReason);
  // Sends per day this campaign could use if it had every selected sender to itself; shared senders make it slower.
  const perDay = selected.reduce((sum, mailbox) => sum + Math.max(0, mailbox.dailySendLimit), 0);
  const emails = ready * intelligence.steps.length;
  const lastDelay = intelligence.steps.reduce((sum, step, index) => sum + (index ? step.waitDays : 0), 0);
  const forecast = { perDay, emails, days: perDay ? Math.ceil(ready / perDay) + lastDelay : null };
  return { revision: intelligence.revision, ready, review, total: rows.length, exclusions, estimated, blockers: [...new Set(blockers)], estimate, usage,
    holds: Object.fromEntries(holds.map((item) => [item.reason, item.count])), forecast, mode: intelligence.mode,
    mailboxes: selected.map(({ emailAddress, dailySendLimit, workingHours }) => ({ email: emailAddress, dailySendLimit, workingHours })) };
}

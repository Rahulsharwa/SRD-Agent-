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
import { permittedEmailitRecipient, sequenceApproval } from "../emailit/campaign";
import { EmailitError } from "../emailit/api";
import { checkEmailitConnection, emailitConnection, listEmailitConnections } from "../emailit/connections";
import { dailyCapacity, scheduleChecks, sendingChecks, testModeCheck, type EmailitLiveCheck, type LaunchCheck, type SenderFacts } from "../launch/checks";
import { outboundTestMode } from "@/lib/outbound/testMode";
import { agentDisplayName } from "@/lib/agent-prompts/config";
import { agentModelChoices, agentModelSettings } from "@/lib/agent-models/store";
import { getByokSettings } from "@/lib/ai/byok";
import { currentPublishedPrompt } from "@/lib/agent-prompts/store";
import { liveCampaignAgents } from "./readiness";
import { isV2Campaign, v2Context } from "../v2/version";
import { approvedOrganizationProfile } from "@/lib/organization-intelligence/store";
import { selectionKey } from "@/lib/ai/openrouter-types";
import { personalizationContext } from "./personalization";
import { IntelligenceError } from "./errors";

const EVIDENCE_EXACT = 60;

/** The agents this campaign needs to send (readiness.ts liveCampaignAgents), with the ones not yet published. */
async function unpublishedWriters(campaign: NonNullable<Awaited<ReturnType<typeof getCampaign>>>) {
  const agents = liveCampaignAgents({ v2: isV2Campaign(campaign), steps: campaign.intelligence!.steps.length });
  const published = await Promise.all(agents.map((agent) => currentPublishedPrompt(agent)));
  return agents.filter((_, index) => !published[index]);
}

type Campaign = NonNullable<Awaited<ReturnType<typeof getCampaign>>>;
type Mailbox = Awaited<ReturnType<typeof listMailboxes>>[number];

/** What the launch gate needs to know about this campaign's senders (launch/checks.ts decides). Emailit is asked live. */
async function senderFacts(campaign: Campaign, mailboxes: Mailbox[]): Promise<{ facts: SenderFacts; selected: Mailbox[] }> {
  const gmailPool = mailboxes.filter((mailbox) => mailbox.provider === "gmail" && (!campaign.mailboxIds || campaign.mailboxIds.includes(mailbox.id)));
  const [connections, googleConnected] = await Promise.all([listEmailitConnections(), campaign.emailitMailboxId ? false : isPlatformConnected("google")]);
  const base = {
    gmail: { googleConnected, selected: gmailPool.map(({ emailAddress, status, dailySendLimit }) => ({ email: emailAddress, status, dailySendLimit })) },
    available: { emailit: connections.filter((item) => item.status !== "disabled").length,
      gmail: mailboxes.filter((mailbox) => mailbox.provider === "gmail" && mailbox.status === "connected").length },
    // In email test mode only test recipients are reached, so a public unsubscribe address is not needed yet.
    publicHttps: hasPublicHttpsOrigin(publicAppUrl()) || outboundTestMode().on,
  };
  if (!campaign.emailitMailboxId) return { facts: { provider: "gmail", emailit: null, ...base }, selected: gmailPool };
  const id = campaign.emailitMailboxId;
  const connection = await emailitConnection(id).catch((error: unknown) => { if (error instanceof EmailitError) return null; throw error; });
  if (!connection) return { facts: { provider: "emailit", emailit: null, ...base }, selected: [] };
  let live: EmailitLiveCheck = "ok";
  if (connection.mailbox.status !== "disabled") {
    // One live call: Emailit must still accept the key and report the sender's domain verified (it updates the stored flags).
    try {
      const view = await checkEmailitConnection(id, "sending");
      if (!view.sendingVerified) live = "domain_unverified";
    } catch (error) {
      if (!(error instanceof EmailitError)) throw error;
      live = error.status === 400 || error.status === 401 || error.status === 403 ? "key_rejected" : "unreachable";
    }
  }
  const fresh = await emailitConnection(id);
  const mailbox = mailboxes.find((item) => item.id === id) ?? fresh.mailbox;
  const webhookSaved = Boolean(fresh.config.webhookId && fresh.signingSecret);
  return {
    facts: { provider: "emailit", ...base, emailit: {
      email: fresh.mailbox.emailAddress, status: fresh.mailbox.status, apiVerified: fresh.config.apiVerified, sendingVerified: fresh.config.sendingVerified,
      dailySendLimit: mailbox.dailySendLimit, webhookSaved, webhookReady: webhookSaved && Boolean(fresh.config.webhookAt), live,
    } },
    selected: [mailbox],
  };
}

const EVIDENCE_SAMPLE = 40;

export async function reviewCampaign(id: string) {
  const campaign = await getCampaign(id);
  if (!campaign?.intelligence) throw new IntelligenceError("Save a campaign strategy first.");
  const { intelligence } = campaign;
  const checks: LaunchCheck[] = [];
  if (!intelligence.approvedAt) checks.push({ id: "strategy", group: "Strategy", message: "Approve the current strategy and sequence.", fix: { step: "sequence", label: "Approve the strategy" } });
  // An AI campaign's emails are written per lead, so approving the strategy is what approves the Emailit
  // sequence (strategy.ts and connections.ts stamp it). A mismatch means the strategy changed since.
  else if (campaign.emailitMailboxId && campaign.emailitApproval !== sequenceApproval(campaign)) {
    checks.push({ id: "strategy-sender", group: "Strategy", message: "The sender changed after the strategy was approved. Approve the strategy again.", fix: { step: "sequence", label: "Approve the strategy" } });
  }
  const mailboxList = await listMailboxes();
  const [{ facts, selected }, profile, missingAgents, rows, [usage]] = await Promise.all([
    senderFacts(campaign, mailboxList),
    approvedOrganizationProfile(), unpublishedWriters(campaign),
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
  if (missingAgents.length) {
    const names = missingAgents.map((agent) => `the ${agentDisplayName(agent)}`);
    checks.push({ id: "agents", group: "AI setup", fix: { href: `/agent-workflows?agent=${missingAgents[0]}`, label: `Publish ${agentDisplayName(missingAgents[0])}` },
      message: `Publish ${names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`} in Agent Workflows: ${names.length === 1 ? "it writes" : "they write"} this campaign's live emails.` });
  }
  if (!profile) checks.push({ id: "profile", group: "AI setup", message: "Approve Organization Intelligence: every email draws on it.", fix: { href: "/settings/organization-intelligence", label: "Approve the profile" } });
  checks.push(...scheduleChecks(v2Context(campaign)), ...sendingChecks(facts));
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
  if (!ready) checks.push(exclusions.approval ? { id: "recipients", group: "Recipients", message: "No lead's emails are approved yet.", fix: { step: "preview", label: "Approve emails" } }
    : exclusions.permission ? { id: "recipients", group: "Recipients", fix: { step: "audience", label: "Record permission" },
      message: `No lead has recorded permission to be emailed (${exclusions.permission.toLocaleString("en-US")} without it). Record where each one's permission came from on the Audience step.` }
    : { id: "recipients", group: "Recipients", message: rows.length ? "No recipients are ready: every lead is excluded below." : "Add leads to this campaign.", fix: { step: "audience", label: "Open the audience" } });
  const testMode = testModeCheck(outboundTestMode(), candidates.map((row) => row.email!));
  if (testMode) checks.push(testMode);
  // Pricing only feeds the estimate: an unreachable model list (outage, revoked key) leaves it unknown instead of failing the review.
  const [modelSettings, shared, models] = await Promise.all([agentModelSettings("outreach"), getByokSettings(), agentModelChoices().catch(() => [])]);
  const preferred = modelSettings.primary ?? shared.defaultModel;
  const pricing = preferred ? models.find((model) => selectionKey({ provider: model.provider, modelId: model.id }) === selectionKey(preferred))?.pricing : null;
  const inputRate = Number(pricing?.prompt ?? NaN);
  const outputRate = Number(pricing?.completion ?? NaN);
  if (!preferred && intelligence.mode === "automatic") checks.push({ id: "model", group: "AI setup", fix: { href: "/settings/agent-models", label: "Choose AI models" },
    message: isV2Campaign(campaign) ? "Select a model for the email writers (Initial outreach) in Settings → AI models." : "Select an Initial Outreach model in Settings → AI models." });
  if (intelligence.mode === "automatic") {
    try {
      await enforceInferenceBudget("openrouter", "outreach");
      // Follow-ups (V2: the Follow-up writer, Agent 03) are written on the follow-up budget.
      if (intelligence.steps.length > 1) await enforceInferenceBudget("openrouter", "followUp");
    } catch (error) {
      if (!(error instanceof ApiBudgetExceeded)) throw error;
      checks.push({ id: "budget", group: "AI setup", message: "The workspace AI budget blocks automatic generation.", fix: { href: "/settings/api-usage", label: "Raise the usage limit" } });
    }
  }
  const estimate = Number.isFinite(inputRate + outputRate) ? ready * intelligence.steps.length * (3500 * inputRate + 450 * outputRate) : null;
  const holds = await db.select({ reason: outreachLeads.holdReason, count: sql<number>`count(*)::int` }).from(outreachLeads)
    .where(and(eq(outreachLeads.campaignId, id), sql`${outreachLeads.holdReason} is not null`,
      inArray(outreachLeads.sequenceStatus, ["pending", "initial_sent", "in_follow_up"]))).groupBy(outreachLeads.holdReason);
  // Sends per day this campaign could use if it had every selected sender to itself; shared senders make it slower.
  const perDay = dailyCapacity(facts);
  const emails = ready * intelligence.steps.length;
  const lastDelay = intelligence.steps.reduce((sum, step, index) => sum + (index ? step.waitDays : 0), 0);
  const forecast = { steps: intelligence.steps.length, perDay, emails, days: perDay && ready ? Math.ceil(ready / perDay) + lastDelay : null };
  const unique = checks.filter((check, index) => checks.findIndex((other) => other.id === check.id) === index);
  return { revision: intelligence.revision, ready, review, total: rows.length, exclusions, estimated, checks: unique, blockers: unique.map((check) => check.message), estimate, usage,
    provider: facts.provider, senderChosen: facts.provider === "emailit" ? Boolean(facts.emailit) : facts.available.gmail > 0, testMode: outboundTestMode().on,
    holds: Object.fromEntries(holds.map((item) => [item.reason, item.count])), forecast, mode: intelligence.mode,
    mailboxes: selected.map(({ emailAddress, dailySendLimit, workingHours, provider }) => ({ email: emailAddress, provider, dailySendLimit, workingHours })) };
}

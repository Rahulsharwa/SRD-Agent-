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
import { outreachLeads, suppressionList } from "../schema";
import { getCampaign } from "../campaigns";
import { listMailboxes } from "../mailboxes";
import { assertEmailitCampaignReady, permittedEmailitRecipient } from "../emailit/campaign";
import { EmailitError } from "../emailit/api";
import { agentModelChoices, agentModelSettings } from "@/lib/agent-models/store";
import { getByokSettings } from "@/lib/ai/byok";
import { currentPublishedPrompt } from "@/lib/agent-prompts/store";
import { approvedOrganizationProfile } from "@/lib/organization-intelligence/store";
import { selectionKey } from "@/lib/ai/openrouter-types";
import { personalizationContext } from "./personalization";
import { IntelligenceError } from "./errors";

export async function reviewCampaign(id: string) {
  const campaign = await getCampaign(id);
  if (!campaign?.intelligence) throw new IntelligenceError("Save a campaign strategy first.");
  const { intelligence } = campaign;
  const blockers: string[] = [];
  if (!intelligence.approvedAt) blockers.push("Approve the current strategy and sequence.");
  if (!hasPublicHttpsOrigin(publicAppUrl())) blockers.push("Configure a public HTTPS origin for unsubscribe links.");
  const [mailboxes, workspace, profile, outreach, followUp, rows, [usage]] = await Promise.all([
    listMailboxes(), campaign.emailitMailboxId ? false : isPlatformConnected("google"),
    approvedOrganizationProfile(), currentPublishedPrompt("outreach"), intelligence.steps.length > 1 ? currentPublishedPrompt("followUp") : true,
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
  if (!profile || !outreach || !followUp) blockers.push("Publish the required agent prompts and approve Organization Intelligence.");
  const selected = mailboxes.filter((mailbox) => mailbox.status === "connected" && (campaign.emailitMailboxId
    ? mailbox.id === campaign.emailitMailboxId : mailbox.provider === "gmail" && (!campaign.mailboxIds || campaign.mailboxIds.includes(mailbox.id))));
  if (!selected.some((mailbox) => mailbox.dailySendLimit > 0)) blockers.push("Select a connected sender with a positive daily limit.");
  if (!campaign.emailitMailboxId && !workspace) blockers.push("Connect Google Workspace.");
  if (campaign.emailitMailboxId) {
    try { await assertEmailitCampaignReady(campaign); }
    catch (error) { if (error instanceof EmailitError) blockers.push(error.message); else throw error; }
  }
  const exclusions = { invalid: 0, suppressed: 0, permission: 0, evidence: 0, approval: 0 };
  let ready = 0;
  for (let offset = 0; offset < rows.length; offset += 8) {
    await Promise.all(rows.slice(offset, offset + 8).map(async (row) => {
      if (!row.email || !z.email().safeParse(row.email).success) { exclusions.invalid += 1; return; }
      if (row.dnc || row.suppressed) { exclusions.suppressed += 1; return; }
      if (!permittedEmailitRecipient(row.permission, row.email)) { exclusions.permission += 1; return; }
      try {
        const context = await personalizationContext(id, row.id, row.step + 1);
        if (!context.eligible) { exclusions.evidence += 1; return; }
        if (intelligence.mode === "manual" && !context.draft?.approvedAt) { exclusions.approval += 1; return; }
        ready += 1;
      } catch (error) {
        if (!(error instanceof IntelligenceError) && !(error instanceof ImportedLeadError)) throw error;
        exclusions.evidence += 1;
      }
    }));
  }
  if (!ready) blockers.push("No recipients are ready. Record permission and resolve eligibility or draft approval.");
  const [modelSettings, shared, models] = await Promise.all([agentModelSettings("outreach"), getByokSettings(), agentModelChoices()]);
  const preferred = modelSettings.primary ?? shared.defaultModel;
  const pricing = preferred ? models.find((model) => selectionKey({ provider: model.provider, modelId: model.id }) === selectionKey(preferred))?.pricing : null;
  const inputRate = Number(pricing?.prompt ?? NaN);
  const outputRate = Number(pricing?.completion ?? NaN);
  if (!preferred && intelligence.mode === "automatic") blockers.push("Select an Initial Outreach model in AI Models.");
  if (intelligence.mode === "automatic") {
    try {
      await enforceInferenceBudget("openrouter", "outreach");
      if (intelligence.steps.length > 1) await enforceInferenceBudget("openrouter", "followUp");
    } catch (error) {
      if (!(error instanceof ApiBudgetExceeded)) throw error;
      blockers.push("The workspace AI budget blocks automatic generation.");
    }
  }
  const estimate = Number.isFinite(inputRate + outputRate) ? ready * intelligence.steps.length * (3500 * inputRate + 450 * outputRate) : null;
  return { revision: intelligence.revision, ready, total: rows.length, exclusions, blockers: [...new Set(blockers)], estimate, usage,
    mailboxes: selected.map(({ emailAddress, dailySendLimit, workingHours }) => ({ email: emailAddress, dailySendLimit, workingHours })) };
}

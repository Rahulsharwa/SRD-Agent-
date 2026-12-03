import { draftFingerprint } from "./policy";
import { withApiUsage } from "@/lib/api-usage/track";
import "server-only";

import { and, eq, asc, gt } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { people, companies } from "@/lib/leads/schema";
import { inOrg } from "@/lib/tenancy/scope";
import { prepareLeadAgent } from "@/lib/imported-leads/model";
import { campaignBrief, campaignSequence, type CampaignIntelligence } from "./types";
import { outreachCampaigns, outreachLeads } from "../schema";
import { getCampaign } from "../campaigns";
import { leadEvidence } from "./personalization";

import { IntelligenceError } from "./errors";

export async function suggestCampaign(id: string, custom: string, organization: string, signal: AbortSignal, brief?: CampaignIntelligence["brief"]) {
  const campaign = await getCampaign(id);
  if (!campaign) throw new IntelligenceError("Campaign unavailable.", 404);
  const audience = await db.select({ lead: outreachLeads, person: people, company: companies }).from(outreachLeads)
    .innerJoin(people, and(inOrg(people), eq(people.id, outreachLeads.personId)))
    .leftJoin(companies, and(inOrg(companies), eq(people.companyId, companies.id)))
    .where(eq(outreachLeads.campaignId, id)).orderBy(asc(outreachLeads.id)).limit(12);
  const samples = await Promise.all(audience.slice(0, 6).map((item) => leadEvidence(item.person, item.company)));
  const run = await prepareLeadAgent("outreach", organization, `campaign:${id}`, signal);
  return withApiUsage({ campaignId: id }, () => run((infer) => infer({
    schema: z.strictObject({ brief: campaignBrief, steps: campaignSequence }),
    tool: "submit_campaign_strategy",
    instructions: "Design an outreach strategy and ordered steps, not actual email copy. Include the number of steps, delay before each, objectives, messaging approach, CTA and stop conditions. Base the ICP and claims strictly on the approved organization profile and supplied evidence. Be explicit about information gaps. The mandatory reply, opt-out, complaint and bounce stop rules cannot be overridden.",
    input: { name: campaign.name, samples, custom, existingBrief: brief ?? campaign.intelligence?.brief },
  })));
}

export async function saveCampaignIntelligence(id: string, expected: number, input: {
  mode: CampaignIntelligence["mode"]; brief: CampaignIntelligence["brief"]; steps: CampaignIntelligence["steps"];
}) {
  return db.transaction(async (tx) => {
    const scope = and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, id));
    const [current] = await tx.select().from(outreachCampaigns).where(scope).for("update");
    if (!current) throw new IntelligenceError("Campaign unavailable.", 404);
    if ((current.intelligence?.revision ?? 0) !== expected) throw new IntelligenceError("The strategy changed. Reload before saving.");
    if (current.status === "active" || current.status === "completed") throw new IntelligenceError("Pause the campaign before editing its strategy.");
    const steps = input.steps.map((step, index) => ({ ...step, waitDays: index === 0 ? 0 : step.waitDays }));
    const [started] = await tx.select({ id: outreachLeads.id }).from(outreachLeads)
      .where(and(eq(outreachLeads.campaignId, id), gt(outreachLeads.currentStep, 0))).limit(1);
    if (started && (!current.intelligence || draftFingerprint(current.intelligence.steps) !== draftFingerprint(steps))) {
      throw new IntelligenceError("This campaign has sent messages. Keep the saved sequence or create a new campaign for changed steps.");
    }
    const old = current.intelligence;
    const history = old ? [{ revision: old.revision, brief: old.brief, steps: old.steps, approvedAt: old.approvedAt }, ...old.history].slice(0, 20) : [];
    const intelligence = { ...input, steps, revision: expected + 1, approvedAt: null, approvedBy: null, history };
    await tx.update(outreachCampaigns).set({ intelligence, emailitApproval: null, updatedAt: new Date(),
      sequence: steps.map((step, index) => ({ stepNumber: index + 1, subject: "", body: "", waitDays: step.waitDays })),
    }).where(scope);
    return intelligence;
  });
}

export async function approveCampaignIntelligence(id: string, revision: number, actor: string) {
  return db.transaction(async (tx) => {
    const scope = and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, id));
    const [row] = await tx.select().from(outreachCampaigns).where(scope).for("update");
    if (!row?.intelligence || row.intelligence.revision !== revision || row.status === "active") {
      throw new IntelligenceError("Review the current saved strategy before approving it.");
    }
    const intelligence = { ...row.intelligence, approvedBy: actor, approvedAt: new Date().toISOString() };
    await tx.update(outreachCampaigns).set({ intelligence, updatedAt: new Date() }).where(scope);
    return intelligence;
  });
}

import { draftFingerprint } from "./policy";
import { withApiUsage } from "@/lib/api-usage/track";
import "server-only";

import { and, eq, asc, gt, inArray, lt, sql } from "drizzle-orm";
import { getPromptTemplate } from "@/lib/observability/langfuse";
import { z } from "zod";
import { db } from "@/lib/db";
import { people, companies } from "@/lib/leads/schema";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { prepareLeadAgent } from "@/lib/imported-leads/model";
import { campaignBrief, campaignSequence, campaignStep, type AiStep, type CampaignIntelligence } from "./types";
import { outreachCampaigns, outreachEmailDrafts, outreachLeads } from "../schema";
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
  const [samples, audienceSummary, task, run] = await Promise.all([
    Promise.all(spread(audience, 6).map((item) => leadEvidence(item.person, item.company))),
    summarizeAudience(id), getPromptTemplate("outreach/campaign-strategy"),
    prepareLeadAgent("outreach", organization, `campaign:${id}`, signal),
  ]);
  let used: { model: string; agentPromptVersion: number; profileVersion: number } | null = null;
  const result = await withApiUsage({ campaignId: id }, () => run((infer, info) => {
    used = info;
    return infer({
      schema: z.strictObject({ brief: campaignBrief, steps: campaignSequence }),
      tool: "submit_campaign_strategy",
      instructions: task.text,
      input: { name: campaign.name, samples, audienceSummary, custom, existingBrief: brief ?? campaign.intelligence?.brief },
    });
  }));
  const info = used as { model: string; agentPromptVersion: number; profileVersion: number } | null;
  return { ...result, basis: { sampleLeadIds: spread(audience, 6).map((item) => item.lead.id), audienceSummary,
    model: info?.model ?? null, agentPromptVersion: info?.agentPromptVersion ?? null, profileVersion: info?.profileVersion ?? null, taskPromptVersion: task.version } };
}

/** Evenly spaced picks across a list, so samples are not just the first rows added. */
export function spread<T>(items: T[], count: number) {
  if (items.length <= count) return items;
  return Array.from({ length: count }, (_, index) => items[Math.floor((index * items.length) / count)]!);
}

/** Who the campaign actually targets: counts of the most common titles, companies and research coverage. */
export async function summarizeAudience(id: string) {
  const top = (column: ReturnType<typeof sql>) => db.execute<{ value: string; count: number }>(sql`
    select ${column} as value, count(*)::int as count from outreach_leads l
    join people p on p.id = l.person_id and p.organization_id = ${currentOrganizationId()}::uuid
    left join companies co on co.id = p.company_id and co.organization_id = p.organization_id
    where l.campaign_id = ${id}::uuid and ${column} is not null and ${column} <> ''
    group by 1 order by 2 desc limit 8`);
  const [titles, companies, [totals]] = await Promise.all([
    top(sql`p.title`), top(sql`co.name`),
    db.select({ total: sql<number>`count(*)::int`, researched: sql<number>`count(*) filter (where ${people.raw} ? 'campaignBaserow')::int` })
      .from(outreachLeads).innerJoin(people, and(inOrg(people), eq(people.id, outreachLeads.personId))).where(eq(outreachLeads.campaignId, id)),
  ]);
  const rows = (result: { rows?: unknown[] } | unknown[]) => (Array.isArray(result) ? result : result.rows ?? []) as { value: string; count: number }[];
  return { total: totals?.total ?? 0, linkedToResearch: totals?.researched ?? 0, titles: rows(titles), companies: rows(companies) };
}

/** Rewrites one step's instructions from a request; the brief and other steps are context only. */
export async function refineStep(id: string, input: { brief: CampaignIntelligence["brief"]; steps: AiStep[]; index: number; request: string },
  organization: string, signal: AbortSignal) {
  const campaign = await getCampaign(id);
  if (!campaign) throw new IntelligenceError("Campaign unavailable.", 404);
  const target = input.steps[input.index];
  if (!target) throw new IntelligenceError("Choose a step to refine.");
  const [task, run] = await Promise.all([getPromptTemplate("outreach/step-refine"), prepareLeadAgent("outreach", organization, `campaign:${id}`, signal)]);
  const step = await withApiUsage({ campaignId: id }, () => run((infer) => infer({
    schema: campaignStep, tool: "submit_campaign_step", instructions: task.text,
    input: { brief: input.brief, position: input.index + 1, of: input.steps.length, step: target, request: input.request,
      otherSteps: input.steps.map((item, index) => index === input.index ? null : { position: index + 1, objective: item.objective, approach: item.approach }).filter(Boolean) },
  })));
  return { ...step, waitDays: input.index === 0 ? 0 : step.waitDays };
}

export async function saveCampaignIntelligence(id: string, expected: number, input: {
  mode: CampaignIntelligence["mode"]; brief: CampaignIntelligence["brief"]; steps: CampaignIntelligence["steps"];
}, options: { autosave?: boolean } = {}) {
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
    // An autosave replaces the unapproved working version instead of filing it in history; approved versions are always kept.
    const history = old && old.revision > 0 && !(options.autosave && !old.approvedAt) ? [{ revision: old.revision, brief: old.brief, steps: old.steps, approvedAt: old.approvedAt }, ...old.history].slice(0, 20) : old?.history ?? [];
    const intelligence = { ...input, steps, revision: expected + 1, approvedAt: null, approvedBy: null, history };
    // A new strategy version retires every live draft of older ones, approvals included.
    await tx.update(outreachEmailDrafts).set({ status: "superseded", updatedAt: new Date() }).where(and(inOrg(outreachEmailDrafts),
      eq(outreachEmailDrafts.campaignId, id), lt(outreachEmailDrafts.strategyRevision, expected + 1),
      inArray(outreachEmailDrafts.status, ["ready", "approved", "needs_review"])));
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

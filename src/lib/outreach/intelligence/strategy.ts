import { draftFingerprint } from "./policy";
import { withApiUsage } from "@/lib/api-usage/track";
import "server-only";

import { and, eq, asc, gt, inArray, lt, sql } from "drizzle-orm";
import { sequenceApproval } from "../emailit/campaign";
import { getPromptTemplate } from "@/lib/observability/langfuse";
import { z } from "zod";
import { db } from "@/lib/db";
import { people, companies } from "@/lib/leads/schema";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { prepareLeadAgent } from "@/lib/imported-leads/model";
import { campaignBrief, campaignSequence, campaignStep, type AiStep, type CampaignIntelligence } from "./types";
import { outreachCampaignRevisions, outreachCampaigns, outreachEmailDrafts, outreachLeads } from "../schema";
import { revisionDecision, type RevisionDecision } from "../revisions";
import { currentPublishedPrompt } from "@/lib/agent-prompts/store";
import { approvedOrganizationProfile } from "@/lib/organization-intelligence/store";
import { getCampaign } from "../campaigns";
import { leadEvidence } from "./personalization";

import { IntelligenceError } from "./errors";
import { v2Context } from "../v2/version";
import { V2_STAGE_COUNT, type CampaignContext } from "../v2/context";
import { normalizeV2Steps, scheduleWaitDays, v2DefaultSteps } from "../v2/steps";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The agent whose prompt and model a campaign's brief and steps are suggested with. V2: the planning
 * agent (Agent 01, the campaign email plan), since a suggestion is planning, not writing; the five-email
 * writer only writes Preview samples. Legacy campaigns: the one that writes their emails.
 */
const campaignWriter = (campaign: Parameters<typeof v2Context>[0]) => v2Context(campaign) ? "v2Research" as const : "outreach" as const;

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
    prepareLeadAgent(campaignWriter(campaign), organization, `campaign:${id}`, signal),
  ]);
  let used: { model: string; agentPromptVersion: number; profileVersion: number } | null = null;
  const raw = await withApiUsage({ campaignId: id }, () => run((infer, info) => {
    used = info;
    return infer({
      // A V2 campaign keeps exactly its five stages; the context rides along as input.
      schema: z.strictObject({ brief: campaignBrief, steps: v2Context(campaign) ? z.array(campaignStep).length(V2_STAGE_COUNT) : campaignSequence }),
      tool: "submit_campaign_strategy",
      instructions: task.text,
      input: { name: campaign.name, samples, audienceSummary, custom, existingBrief: brief ?? campaign.intelligence?.brief,
        ...(v2Context(campaign) ? { campaignContext: v2Context(campaign) } : {}) },
    });
  }));
  const info = used as { model: string; agentPromptVersion: number; profileVersion: number } | null;
  const context = v2Context(campaign);
  const result = context ? { ...raw, steps: normalizeV2Steps(context, raw.steps) } : raw;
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
  const [task, run] = await Promise.all([getPromptTemplate("outreach/step-refine"), prepareLeadAgent(campaignWriter(campaign), organization, `campaign:${id}`, signal)]);
  const step = await withApiUsage({ campaignId: id }, () => run((infer) => infer({
    schema: campaignStep, tool: "submit_campaign_step", instructions: task.text,
    input: { brief: input.brief, position: input.index + 1, of: input.steps.length, step: target, request: input.request,
      otherSteps: input.steps.map((item, index) => index === input.index ? null : { position: index + 1, objective: item.objective, approach: item.approach }).filter(Boolean) },
  })));
  const context = v2Context(campaign);
  if (context) return { ...step, waitDays: scheduleWaitDays(context)[input.index] ?? 0 };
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
    const context = v2Context(current);
    let steps: AiStep[];
    try {
      steps = context ? normalizeV2Steps(context, input.steps) : input.steps.map((step, index) => ({ ...step, waitDays: index === 0 ? 0 : step.waitDays }));
    } catch (error) {
      if (error instanceof RangeError) throw new IntelligenceError(error.message);
      throw error;
    }
    const [started] = await tx.select({ id: outreachLeads.id }).from(outreachLeads)
      .where(and(eq(outreachLeads.campaignId, id), gt(outreachLeads.currentStep, 0))).limit(1);
    if (started && (!current.intelligence || draftFingerprint(current.intelligence.steps) !== draftFingerprint(steps))) {
      throw new IntelligenceError("This campaign has sent messages. Keep the saved sequence or create a new campaign for changed steps.");
    }
    const old = current.intelligence;
    // An autosave replaces the unapproved working version instead of filing it in history; approved versions are always kept.
    const history = old && old.revision > 0 && !(options.autosave && !old.approvedAt) ? [{ revision: old.revision, brief: old.brief, steps: old.steps, approvedAt: old.approvedAt, ...(old.context ? { context: old.context } : {}) }, ...old.history].slice(0, 20) : old?.history ?? [];
    // The context is never dropped or replaced here: only updateCampaignContext changes it.
    const intelligence = { ...input, steps, revision: expected + 1, approvedAt: null, approvedBy: null, history, ...(context ? { context } : {}) };
    // A new strategy version retires the live drafts of older ones, approvals included, for every lead that
    // will move to it (no email sent yet). A lead mid-sequence keeps its revision and its drafts (plan §3.4).
    await tx.update(outreachEmailDrafts).set({ status: "superseded", updatedAt: new Date() }).where(and(inOrg(outreachEmailDrafts),
      eq(outreachEmailDrafts.campaignId, id), lt(outreachEmailDrafts.strategyRevision, expected + 1),
      inArray(outreachEmailDrafts.status, ["ready", "approved", "needs_review"]),
      sql`exists (select 1 from outreach_leads l where l.id = ${outreachEmailDrafts.leadId} and l.current_step = 0)`));
    await tx.update(outreachCampaigns).set({ intelligence, emailitApproval: null, updatedAt: new Date(),
      sequence: steps.map((step, index) => ({ stepNumber: index + 1, subject: "", body: "", waitDays: step.waitDays })),
    }).where(scope);
    return intelligence;
  });
}

/**
 * Changes a V2 campaign's context (event dates, offering, schedule …). It is
 * a new strategy revision that needs approval like any other. The type and
 * the architecture are fixed at creation. Unsent drafts and research written
 * for the old context are retired; sent ones are history and stay. Due times
 * need no rewrite: timing.ts reads the current context every time.
 */
export async function updateCampaignContext(id: string, expected: number, next: CampaignContext) {
  return db.transaction(async (tx) => {
    const scope = and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, id));
    const [current] = await tx.select().from(outreachCampaigns).where(scope).for("update");
    if (!current) throw new IntelligenceError("Campaign unavailable.", 404);
    const old = v2Context(current);
    if (!old || !current.intelligence) throw new IntelligenceError("Only a Corporate, Event or Occasion campaign has a context.", 409);
    if (current.intelligence.revision !== expected) throw new IntelligenceError("The strategy changed. Reload before saving.");
    if (current.status === "active" || current.status === "completed") throw new IntelligenceError("Pause the campaign before editing its context.");
    if (next.campaignType !== old.campaignType) throw new IntelligenceError("The campaign type is fixed. Create a new campaign for a different type.");
    const [unsettled] = await tx.execute<{ id: string }>(sql`select e.id from outreach_emails e join outreach_leads l on l.id = e.lead_id
      where l.campaign_id = ${id}::uuid and e.status in ('scheduled','uncertain','manual_review') limit 1`)
      .then((result) => (Array.isArray(result) ? result : (result as { rows?: { id: string }[] }).rows ?? []) as { id: string }[]);
    if (unsettled) throw new IntelligenceError("A send is still settling. Try again once it is sent or resolved.", 409);
    const intel = current.intelligence;
    const history = intel.revision > 0 ? [{ revision: intel.revision, brief: intel.brief, steps: intel.steps, approvedAt: intel.approvedAt, context: old }, ...intel.history].slice(0, 20) : intel.history;
    const steps = normalizeV2Steps(next, intel.steps.length === V2_STAGE_COUNT ? intel.steps : v2DefaultSteps(next));
    const intelligence: CampaignIntelligence = { ...intel, context: next, steps, revision: expected + 1, approvedAt: null, approvedBy: null, history };
    const retired = await tx.update(outreachEmailDrafts).set({ status: "superseded", updatedAt: new Date() }).where(and(inOrg(outreachEmailDrafts),
      eq(outreachEmailDrafts.campaignId, id), inArray(outreachEmailDrafts.status, ["ready", "approved", "needs_review", "preview_only", "failed"])))
      .returning({ id: outreachEmailDrafts.id });
    await tx.update(outreachCampaigns).set({ intelligence, emailitApproval: null, updatedAt: new Date(),
      sequence: steps.map((step, index) => ({ stepNumber: index + 1, subject: "", body: "", waitDays: step.waitDays })),
    }).where(scope);
    // Unsent stages are re-timed from the new dates: the send worker computes each lead's
    // next stage again (and parks it until then); nothing already sent is touched.
    await tx.update(outreachLeads).set({ holdReason: null, updatedAt: new Date(),
      nextSendAt: sql`case when ${outreachLeads.sequenceStatus} = 'pending' then null else now() end` })
      .where(and(eq(outreachLeads.campaignId, id), inArray(outreachLeads.sequenceStatus, ["pending", "initial_sent", "in_follow_up"])));
    return { intelligence, retiredDrafts: retired.length };
  });
}

export async function approveCampaignIntelligence(id: string, revision: number, actor: string) {
  return db.transaction(async (tx) => {
    const scope = and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, id));
    const [row] = await tx.select().from(outreachCampaigns).where(scope).for("update");
    if (!row?.intelligence || row.intelligence.revision !== revision || row.status === "active") {
      throw new IntelligenceError("Review the current saved strategy before approving it.");
    }
    const approvedAt = new Date();
    const intelligence = { ...row.intelligence, approvedBy: actor, approvedAt: approvedAt.toISOString() };
    // An AI campaign's emails are written per lead from this strategy, so approving it is what approves
    // the Emailit sequence too (the fingerprint the send path checks); there is no template to approve.
    await tx.update(outreachCampaigns).set({ intelligence, updatedAt: approvedAt,
      emailitApproval: row.emailitMailboxId ? sequenceApproval({ ...row, intelligence }) : null }).where(scope);
    const v2 = v2Context(row);
    const [outreachPrompt, followUpPrompt, profile, ...v2Prompts] = await Promise.all([
      currentPublishedPrompt("outreach"), currentPublishedPrompt("followUp"), approvedOrganizationProfile(),
      ...(v2 ? (["v2Research", "v2FirstTouch", "v2FollowUp", "v2Reply", "v2Sequence"] as const).map((agent) => currentPublishedPrompt(agent)) : [])]);
    const [audience] = await tx.select({ total: sql<number>`count(*)::int` }).from(outreachLeads).where(eq(outreachLeads.campaignId, id));
    // The approved revision, kept forever (append-only); enrollments then move or stay by their state.
    await tx.insert(outreachCampaignRevisions).values({
      organizationId: currentOrganizationId(), campaignId: id, revision, mode: intelligence.mode, brief: intelligence.brief, steps: intelligence.steps,
      campaignSnapshot: { name: row.name, mailboxIds: row.mailboxIds, priority: row.priority, scheduling: row.scheduling, emailitMailboxId: row.emailitMailboxId,
        ...(v2 ? { context: v2 } : {}) },
      audience: { enrolled: audience?.total ?? 0 },
      promptVersions: { outreach: outreachPrompt?.version ?? null, followUp: followUpPrompt?.version ?? null, organizationProfile: profile?.version ?? null,
        ...(v2 ? { v2Research: v2Prompts[0]?.version ?? null, v2FirstTouch: v2Prompts[1]?.version ?? null, v2FollowUp: v2Prompts[2]?.version ?? null, v2Reply: v2Prompts[3]?.version ?? null,
          v2Sequence: v2Prompts[4]?.version ?? null } : {}) },
      approvedBy: actor, approvedAt, source: "approval",
    }).onConflictDoNothing();
    const switched = await applyRevisionToEnrollments(tx, id, revision);
    return { ...intelligence, switched };
  });
}

/**
 * The §3.4 switching rules on approval: an enrollment with nothing sent moves to
 * the new revision (its old drafts were retired when the revision was saved); one
 * mid-sequence, sending, stopped or suppressed keeps what it has. Returns counts.
 */
export async function applyRevisionToEnrollments(tx: Tx, campaignId: string, revision: number) {
  const leads = await tx.select({
    id: outreachLeads.id, sequenceStatus: outreachLeads.sequenceStatus, currentStep: outreachLeads.currentStep, campaignRevision: outreachLeads.campaignRevision,
    // Qualified by hand: a column in a select list renders unqualified, which inside this subquery would mean e.id.
    unsettledSend: sql<boolean>`exists (select 1 from outreach_emails e where e.lead_id = "outreach_leads"."id" and e.status in ('scheduled','uncertain','manual_review'))`,
  }).from(outreachLeads).where(eq(outreachLeads.campaignId, campaignId)).for("update");
  const [previous] = await tx.select({ revision: sql<number | null>`max(${outreachCampaignRevisions.revision})::int` }).from(outreachCampaignRevisions)
    .where(and(inOrg(outreachCampaignRevisions), eq(outreachCampaignRevisions.campaignId, campaignId), lt(outreachCampaignRevisions.revision, revision)));
  const counts: Record<RevisionDecision, number> = { move: 0, keep: 0, stopped: 0, suppressed: 0 };
  const move: string[] = [];
  const pin: string[] = [];
  for (const lead of leads) {
    const decision = revisionDecision(lead);
    counts[decision] += 1;
    if (decision === "move") move.push(lead.id);
    // A lead that keeps its revision but never had one recorded ran on the one before this.
    else if (lead.campaignRevision === null && previous?.revision) pin.push(lead.id);
  }
  for (let offset = 0; offset < move.length; offset += 1000) {
    await tx.update(outreachLeads).set({ campaignRevision: revision }).where(inArray(outreachLeads.id, move.slice(offset, offset + 1000)));
  }
  for (let offset = 0; offset < pin.length; offset += 1000) {
    await tx.update(outreachLeads).set({ campaignRevision: previous!.revision }).where(inArray(outreachLeads.id, pin.slice(offset, offset + 1000)));
  }
  return { moved: counts.move, kept: counts.keep, stopped: counts.stopped, suppressed: counts.suppressed };
}

import "server-only";

import { and, asc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { people, companies } from "@/lib/leads/schema";
import { apiUsageEvents } from "@/lib/api-usage/schema";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { outreachCampaigns, outreachEmailDrafts, outreachLeads } from "../schema";
import { getCampaign } from "../campaigns";
import { stopCampaignLeads } from "../stopLeads";
import { IntelligenceError } from "./errors";

/**
 * Every enrolled lead's email for one step of an AI campaign, as the builder's
 * drafts table and Review & Launch list them (ADR-005): one row per lead, its
 * live draft (or none), why it is held, and what writing it cost.
 */
export const draftStatusFilter = z.enum(["all", "missing", "generating", "ready", "approved", "needs_review", "failed", "sent"]);
export const draftListQuery = z.object({
  step: z.coerce.number().int().min(1).max(8).default(1),
  status: draftStatusFilter.default("all"),
  q: z.string().trim().max(120).default(""),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});
export type DraftListQuery = z.infer<typeof draftListQuery>;
const PAGE = 50;
export const MAX_BULK = 5000;
const RUNNING = ["pending", "initial_sent", "in_follow_up"] as const;
/** The strategy revision each lead's drafts belong to (plan §3.4; revisions.ts effectiveRevision). */
const leadRevision = sql`(case when ${outreachLeads.campaignRevision} is not null and ${outreachLeads.currentStep} > 0
  then ${outreachLeads.campaignRevision} else (${outreachCampaigns.intelligence}->>'revision')::int end)`;

/** The lead's state for this step, computed in SQL so lists, counts and bulk selections agree. */
function stepState(step: number, liveStatus: unknown) {
  return sql<string>`case
    when ${outreachLeads.currentStep} >= ${step} then 'sent'
    when exists (select 1 from outreach_email_drafts g where g.lead_id = ${outreachLeads.id} and g.step = ${step} and g.status = 'generating'
      and g.updated_at > now() - interval '3 minutes') then 'generating'
    when ${liveStatus} is not null then ${liveStatus}
    when exists (select 1 from outreach_email_drafts f where f.lead_id = ${outreachLeads.id} and f.step = ${step} and f.status = 'failed'
      and f.strategy_revision = ${leadRevision}) then 'failed'
    else 'missing' end`;
}

function base(campaignId: string, query: Pick<DraftListQuery, "step" | "q">) {
  const term = query.q ? `%${query.q}%` : null;
  const where: (SQL | undefined)[] = [
    inOrg(outreachCampaigns), eq(outreachLeads.campaignId, campaignId), inArray(outreachLeads.sequenceStatus, [...RUNNING, "sequence_completed", "reply_received"]),
    term ? or(ilike(people.email, term), ilike(people.fullName, term), ilike(companies.name, term)) : undefined,
  ];
  // The live draft of the campaign's current strategy revision.
  const live = db.select({ leadId: outreachEmailDrafts.leadId, id: outreachEmailDrafts.id, status: outreachEmailDrafts.status, subject: outreachEmailDrafts.subject,
    model: outreachEmailDrafts.model, generatedAt: outreachEmailDrafts.generatedAt, approvedAt: outreachEmailDrafts.approvedAt, executionId: outreachEmailDrafts.executionId,
    revision: outreachEmailDrafts.strategyRevision })
    .from(outreachEmailDrafts).where(and(inOrg(outreachEmailDrafts), eq(outreachEmailDrafts.campaignId, campaignId), eq(outreachEmailDrafts.step, query.step),
      inArray(outreachEmailDrafts.status, ["ready", "approved", "needs_review"]))).as("live");
  return { live, where: and(...where) };
}

export async function listDrafts(campaignId: string, query: DraftListQuery) {
  const campaign = await getCampaign(campaignId);
  if (!campaign?.intelligence) throw new IntelligenceError("Save a campaign strategy first.", 404);
  // Before a sequence exists the list still serves the enrolled audience (every row "missing").
  if (campaign.intelligence.steps.length && query.step > campaign.intelligence.steps.length) throw new IntelligenceError("That step is not in the sequence.");
  const { live, where } = base(campaignId, query);
  const state = stepState(query.step, live.status);
  const from = () => db.select({
    leadId: outreachLeads.id, name: people.fullName, email: people.email, company: companies.name, title: people.title,
    holdReason: outreachLeads.holdReason, currentStep: outreachLeads.currentStep, sequenceStatus: outreachLeads.sequenceStatus,
    draftId: live.id, subject: live.subject, model: live.model, generatedAt: live.generatedAt, approvedAt: live.approvedAt,
    stale: sql<boolean>`${live.revision} is not null and ${live.revision} <> ${leadRevision}`,
    cost: sql<number | null>`(select sum(coalesce(${apiUsageEvents.actualCost}, ${apiUsageEvents.estimatedCost}))::double precision from ${apiUsageEvents}
      where ${apiUsageEvents.organizationId} = ${currentOrganizationId()} and ${apiUsageEvents.executionId} = ${live.executionId}::text)`,
    state,
  }).from(outreachLeads)
    .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
    .innerJoin(people, and(inOrg(people), eq(people.id, outreachLeads.personId)))
    .leftJoin(companies, and(inOrg(companies), eq(companies.id, people.companyId)))
    .leftJoin(live, eq(live.leadId, outreachLeads.id));
  const filtered = query.status === "all" ? where : and(where, sql`${state} = ${query.status}`);
  const [rows, counts] = await Promise.all([
    from().where(filtered).orderBy(asc(people.fullName), asc(outreachLeads.id)).limit(PAGE).offset((query.page - 1) * PAGE),
    db.select({ state, count: sql<number>`count(*)::int` }).from(outreachLeads)
      .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
      .innerJoin(people, and(inOrg(people), eq(people.id, outreachLeads.personId)))
      .leftJoin(companies, and(inOrg(companies), eq(companies.id, people.companyId)))
      .leftJoin(live, eq(live.leadId, outreachLeads.id)).where(where).groupBy(sql`1`),
  ]);
  const byState = Object.fromEntries(counts.map((item) => [item.state, item.count])) as Record<string, number>;
  const total = query.status === "all" ? Object.values(byState).reduce((sum, value) => sum + value, 0) : byState[query.status] ?? 0;
  return { rows, total, page: query.page, pageSize: PAGE, step: query.step, counts: byState, mode: campaign.intelligence.mode,
    revision: campaign.intelligence.revision, approved: Boolean(campaign.intelligence.approvedAt) };
}

/** The lead ids a bulk selection means: explicit ids, or every lead matching the list filter minus exceptions. */
export async function resolveSelection(campaignId: string, selection: { ids: string[] } | { all: true; except: string[]; filter: DraftListQuery }) {
  if ("ids" in selection) {
    if (selection.ids.length > MAX_BULK) throw new IntelligenceError(`Select at most ${MAX_BULK} leads.`);
    const rows = selection.ids.length ? await db.select({ id: outreachLeads.id }).from(outreachLeads)
      .innerJoin(outreachCampaigns, and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, outreachLeads.campaignId)))
      .where(and(eq(outreachLeads.campaignId, campaignId), inArray(outreachLeads.id, selection.ids))) : [];
    return rows.map((row) => row.id);
  }
  const { live, where } = base(campaignId, selection.filter);
  const state = stepState(selection.filter.step, live.status);
  const rows = await db.select({ id: outreachLeads.id }).from(outreachLeads)
    .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
    .innerJoin(people, and(inOrg(people), eq(people.id, outreachLeads.personId)))
    .leftJoin(companies, and(inOrg(companies), eq(companies.id, people.companyId)))
    .leftJoin(live, eq(live.leadId, outreachLeads.id))
    .where(selection.filter.status === "all" ? where : and(where, sql`${state} = ${selection.filter.status}`)).limit(MAX_BULK + 1);
  if (rows.length > MAX_BULK) throw new IntelligenceError(`Narrow the selection to ${MAX_BULK} leads or fewer.`);
  const except = new Set(selection.except);
  return rows.map((row) => row.id).filter((id) => !except.has(id));
}

/**
 * Approves (or sends back for review) the live, unsent drafts of one step for
 * these leads, under the campaign lock so a strategy change cannot interleave.
 * Only drafts of the current, approved strategy revision qualify; a draft whose
 * evidence changed since is still rejected at send time by its cache key.
 */
export async function reviewDrafts(campaignId: string, leadIds: string[], step: number, decision: "approve" | "reject", actor: string) {
  if (!leadIds.length) return { requested: 0, applied: 0, skipped: [] as { reason: string; count: number }[] };
  // Step 0 is a V2 enrollment's research: never approved or sent as an email.
  if (!Number.isInteger(step) || step < 1) throw new IntelligenceError("That step is not in the sequence.");
  return db.transaction(async (tx) => {
    const [campaign] = await tx.select({ intelligence: outreachCampaigns.intelligence }).from(outreachCampaigns)
      .where(and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, campaignId))).for("update");
    const strategy = campaign?.intelligence;
    if (!strategy) throw new IntelligenceError("Campaign unavailable.", 404);
    if (decision === "approve" && !strategy.approvedAt) throw new IntelligenceError("Approve the strategy before approving emails.");
    const from = decision === "approve" ? ["ready", "needs_review"] as const : ["ready", "approved"] as const;
    const now = new Date();
    const changed = await tx.update(outreachEmailDrafts).set(decision === "approve"
      ? { status: "approved", approvedAt: now, approvedBy: actor, updatedAt: now }
      : { status: "needs_review", approvedAt: null, approvedBy: null, updatedAt: now })
      .where(and(inOrg(outreachEmailDrafts), eq(outreachEmailDrafts.campaignId, campaignId), eq(outreachEmailDrafts.step, step),
        inArray(outreachEmailDrafts.status, [...from]), inArray(outreachEmailDrafts.leadId, leadIds),
        // The lead's own revision (plan §3.4): current, or the older one a lead mid-sequence keeps.
        sql`exists (select 1 from outreach_leads l where l.id = ${outreachEmailDrafts.leadId} and l.current_step < ${step}
          and ${outreachEmailDrafts.strategyRevision} = (case when l.campaign_revision is not null and l.current_step > 0
            then l.campaign_revision else ${strategy.revision} end))`))
      .returning({ id: outreachEmailDrafts.id, leadId: outreachEmailDrafts.leadId });
    if (changed.length) {
      // Keep the legacy jsonb copy in step (rollback compatibility).
      const ids = changed.map((item) => item.id);
      await tx.execute(sql`update outreach_leads l set personalized_drafts = (
          select jsonb_agg(case when d.draft->>'id' in (${sql.join(ids.map((value) => sql`${value}`), sql`, `)})
            then d.draft || ${decision === "approve"
              ? sql`jsonb_build_object('approvedAt', ${now.toISOString()}::text, 'approvedBy', ${actor}::text)`
              : sql`jsonb_build_object('approvedAt', null, 'approvedBy', null)`}
            else d.draft end order by d.position)
          from jsonb_array_elements(l.personalized_drafts) with ordinality d(draft, position))
        where l.id in (${sql.join(changed.map((item) => sql`${item.leadId}::uuid`), sql`, `)}) and l.campaign_id = ${campaignId}::uuid and jsonb_typeof(l.personalized_drafts) = 'array'`);
    }
    const skipped = leadIds.length - changed.length;
    return { requested: leadIds.length, applied: changed.length,
      skipped: skipped ? [{ reason: decision === "approve" ? "No current draft ready for approval" : "No current draft to send back", count: skipped }] : [] };
  });
}

/** Ends the sequence for the selected leads (stopLeads.ts semantics: not a suppression). */
export async function stopSelected(campaignId: string, leadIds: string[]) {
  const rows = leadIds.length ? await db.select({ email: people.email }).from(outreachLeads)
    .innerJoin(outreachCampaigns, and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, outreachLeads.campaignId)))
    .innerJoin(people, and(inOrg(people), eq(people.id, outreachLeads.personId)))
    .where(and(eq(outreachLeads.campaignId, campaignId), inArray(outreachLeads.id, leadIds))) : [];
  const result = await stopCampaignLeads(campaignId, rows.flatMap((row) => row.email ? [row.email] : []));
  if (!result) throw new IntelligenceError("Campaign unavailable.", 404);
  return { requested: leadIds.length, applied: result.stopped,
    skipped: [{ reason: "Sequence already ended", count: result.alreadyEnded }, { reason: "No email address", count: leadIds.length - rows.filter((row) => row.email).length }]
      .filter((item) => item.count > 0) };
}

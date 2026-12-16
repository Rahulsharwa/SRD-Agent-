import "server-only";

/**
 * The V2 Preview, organised by lead: the list shows each lead's five emails
 * as five marks and one status, and a lead's page shows its research and all
 * five emails with their planned dates. Approval covers the five together.
 */
import { and, asc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { companies, people } from "@/lib/leads/schema";
import { inOrg } from "@/lib/tenancy/scope";
import { personResearch } from "@/lib/research/store";
import { outreachCampaigns, outreachLeads } from "../schema";
import { getCampaign } from "../campaigns";
import { renderV2EmailHtml } from "../v2/html";
import { plannedSequenceDates } from "../v2/timing";
import { SEQUENCE_ANGLES, angleLabel } from "../v2/sequence";
import type { V2Output } from "../v2/types";
import { reviewDrafts } from "./drafts";
import { IntelligenceError, shownError } from "./errors";
import { personalizationContext } from "./personalization";

export const SEQUENCE_STATUSES = ["not_written", "writing", "needs_review", "approved", "problem"] as const;
export type SequenceStatus = (typeof SEQUENCE_STATUSES)[number];
/** One step's mark: as the step list's states, plus `held` (the writer declined; a person decides). */
export type StepMark = "missing" | "generating" | "ready" | "approved" | "needs_review" | "failed" | "held" | "sent";

export const sequenceListQuery = z.object({
  status: z.enum(["all", ...SEQUENCE_STATUSES]).default("all"),
  q: z.string().trim().max(120).default(""),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});
const PAGE = 50;
const RUNNING = ["pending", "initial_sent", "in_follow_up", "sequence_completed", "reply_received"] as const;
const leadRevision = sql`(case when ${outreachLeads.campaignRevision} is not null and ${outreachLeads.currentStep} > 0
  then ${outreachLeads.campaignRevision} else (${outreachCampaigns.intelligence}->>'revision')::int end)`;

/** A step's mark in SQL, so the list, its counts and its filter agree. */
function markSql(step: number) {
  return sql<StepMark>`case
    when ${outreachLeads.currentStep} >= ${step} then 'sent'
    when exists (select 1 from outreach_email_drafts g where g.lead_id = ${outreachLeads.id} and g.step = ${step} and g.status = 'generating'
      and g.updated_at > now() - interval '3 minutes') then 'generating'
    when exists (select 1 from outreach_email_drafts d where d.lead_id = ${outreachLeads.id} and d.step = ${step} and d.status = 'approved') then 'approved'
    when exists (select 1 from outreach_email_drafts d where d.lead_id = ${outreachLeads.id} and d.step = ${step} and d.status = 'needs_review') then 'needs_review'
    when exists (select 1 from outreach_email_drafts d where d.lead_id = ${outreachLeads.id} and d.step = ${step} and d.status = 'ready') then 'ready'
    when exists (select 1 from outreach_email_drafts f where f.lead_id = ${outreachLeads.id} and f.step = ${step} and f.status = 'failed'
      and f.agent_output is not null and f.strategy_revision = ${leadRevision}) then 'held'
    when exists (select 1 from outreach_email_drafts f where f.lead_id = ${outreachLeads.id} and f.step = ${step} and f.status = 'failed'
      and f.strategy_revision = ${leadRevision}) then 'failed'
    else 'missing' end`;
}

/** The lead's status from its marks (pure; the SQL below says the same). */
export function sequenceStatus(marks: StepMark[], holdReason: string | null): SequenceStatus {
  if (marks.includes("generating")) return "writing";
  if (marks.includes("failed") || holdReason === "not_eligible" || holdReason === "generation_failed") return "problem";
  if (marks.every((mark) => mark === "approved" || mark === "sent")) return "approved";
  if (marks.some((mark) => mark === "ready" || mark === "needs_review" || mark === "held")) return "needs_review";
  return "not_written";
}

function statusSql(marks: SQL[]) {
  const any = (values: string[]) => sql.join(marks.map((mark) => sql`${mark} in (${sql.join(values.map((value) => sql`${value}`), sql`, `)})`), sql` or `);
  const all = (values: string[]) => sql.join(marks.map((mark) => sql`${mark} in (${sql.join(values.map((value) => sql`${value}`), sql`, `)})`), sql` and `);
  return sql<SequenceStatus>`case
    when ${any(["generating"])} then 'writing'
    when ${any(["failed"])} or ${outreachLeads.holdReason} in ('not_eligible', 'generation_failed') then 'problem'
    when ${all(["approved", "sent"])} then 'approved'
    when ${any(["ready", "needs_review", "held"])} then 'needs_review'
    else 'not_written' end`;
}

export async function listSequenceLeads(campaignId: string, query: z.infer<typeof sequenceListQuery>) {
  const campaign = await getCampaign(campaignId);
  if (!campaign?.intelligence) throw new IntelligenceError("Save a campaign strategy first.", 404);
  const steps = Math.max(1, campaign.intelligence.steps.length);
  const marks = Array.from({ length: steps }, (_, index) => markSql(index + 1));
  const status = statusSql(marks);
  const term = query.q ? `%${query.q}%` : null;
  const where = and(inOrg(outreachCampaigns), eq(outreachLeads.campaignId, campaignId), inArray(outreachLeads.sequenceStatus, [...RUNNING]),
    term ? or(ilike(people.email, term), ilike(people.fullName, term), ilike(companies.name, term)) : undefined);
  const rowsQuery = db.select({ leadId: outreachLeads.id, name: people.fullName, email: people.email, company: companies.name, title: people.title,
    holdReason: outreachLeads.holdReason, currentStep: outreachLeads.currentStep,
    marks: sql<StepMark[]>`array[${sql.join(marks, sql`, `)}]::text[]`, status }).from(outreachLeads)
    .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
    .innerJoin(people, and(inOrg(people), eq(people.id, outreachLeads.personId)))
    .leftJoin(companies, and(inOrg(companies), eq(companies.id, people.companyId)))
    .where(query.status === "all" ? where : and(where, sql`${status} = ${query.status}`))
    .orderBy(asc(outreachLeads.createdAt), asc(outreachLeads.id)).limit(PAGE).offset((query.page - 1) * PAGE);
  const countsQuery = db.select({ status, count: sql<number>`count(*)::int` }).from(outreachLeads)
    .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
    .innerJoin(people, and(inOrg(people), eq(people.id, outreachLeads.personId)))
    .leftJoin(companies, and(inOrg(companies), eq(companies.id, people.companyId)))
    .where(where).groupBy(sql`1`);
  const [rows, counts] = await Promise.all([rowsQuery, countsQuery]);
  const byStatus = Object.fromEntries(counts.map((item) => [item.status, item.count])) as Partial<Record<SequenceStatus, number>>;
  const total = query.status === "all" ? Object.values(byStatus).reduce((sum, value) => sum + (value ?? 0), 0) : byStatus[query.status] ?? 0;
  return { rows, total, page: query.page, pageSize: PAGE, steps, counts: byStatus, mode: campaign.intelligence.mode,
    approved: Boolean(campaign.intelligence.approvedAt), allApproved: total > 0 && (byStatus.approved ?? 0) === Object.values(byStatus).reduce((sum, value) => sum + (value ?? 0), 0) };
}

type Why = { approach: string | null; whyThisEmail: string | null; newValue: string | null; techniques: { id: string; name: string; excerpt: string | null }[] };

/** One lead's whole sequence: who they are, the research with its sources, and each email with its planned date. */
export async function sequencePreviewPayload(campaignId: string, leadId: string) {
  const first = await personalizationContext(campaignId, leadId, 1);
  const count = first.strategy.steps.length;
  const contexts = [first, ...await Promise.all(Array.from({ length: count - 1 }, (_, index) => personalizationContext(campaignId, leadId, index + 2)))];
  const research = await personResearch(first.person.id);
  const sources = new Map((research?.sources ?? []).map((source) => [source.id, source]));
  const factSources = new Map((research?.facts ?? []).map((fact) => [fact.id, fact.sources.map((id) => sources.get(id)).filter((source) => source !== undefined)
    .map((source) => ({ label: source.label, url: source.url ?? null }))]));
  const sentAt = contexts.map((context) => context.v2?.sent.find((email) => email.stepNumber === context.step)?.sentAt ?? null);
  const planned = first.v2 ? plannedSequenceDates(first.v2.context, sentAt, new Date()) : contexts.map(() => null);
  const emails = contexts.map((context, index) => {
    const draft = context.draft ?? context.v2?.previewDraft ?? null;
    const output = draft?.agentOutput as (V2Output & { sequence?: { angle?: string } }) | null | undefined;
    const intelligence = output?.sales_intelligence as (V2Output["sales_intelligence"] & { outreach_approach?: string | null; why_this_email?: string | null; new_value?: string | null }) | undefined;
    const sent = context.lead.currentStep >= context.step;
    const why: Why | null = intelligence ? { approach: intelligence.outreach_approach ?? null, whyThisEmail: intelligence.why_this_email ?? null,
      newValue: intelligence.new_value ?? null,
      techniques: intelligence.techniques_used.map((use) => ({ id: use.technique_id, name: use.technique, excerpt: use.email_excerpt })) } : null;
    return {
      step: context.step, angle: angleLabel(output?.sequence?.angle ?? SEQUENCE_ANGLES[index] ?? ""), plannedAt: planned[index]?.toISOString() ?? null, sent,
      draft: draft && { id: draft.id, subject: draft.subject, body: draft.body, status: draft.status, editedBy: draft.editedBy, generatedAt: draft.generatedAt,
        model: draft.model, agentPromptVersion: draft.agentPromptVersion, warnings: (output as { warnings?: string[] } | null)?.warnings ?? [] },
      html: draft && context.v2 ? renderV2EmailHtml(draft.body) : null,
      why, generating: context.generating, failures: context.failures, lastError: shownError(context.lastError),
      held: context.v2?.declined?.lastError ?? null,
    };
  });
  return {
    lead: { id: first.lead.id, name: first.person.fullName, email: first.person.email, title: first.person.title, company: first.company?.name ?? null,
      holdReason: first.lead.holdReason, currentStep: first.lead.currentStep },
    facts: first.evidence.facts.map((fact) => ({ ...fact, sources: factSources.get(fact.id) ?? [] })),
    researchVerified: first.evidence.approvedResearch, eligible: first.eligible, ready: first.ready, mode: first.strategy.mode,
    approvedStrategy: Boolean(first.strategy.approvedAt), preview: first.v2?.mode === "preview",
    researchHeld: first.v2?.research?.status === "needs_review" ? first.v2.research.lastError ?? "Research is held for review." : null,
    emails,
  };
}

/**
 * Approves the lead's unsent emails together. All of them must be written and
 * current: one missing or outdated email blocks the approval of the rest.
 */
export async function approveSequence(campaignId: string, leadId: string, actor: string) {
  const payload = await sequencePreviewPayload(campaignId, leadId);
  const open = payload.emails.filter((email) => !email.sent);
  const missing = open.filter((email) => !email.draft || email.draft.status === "preview_only");
  if (missing.length) throw new IntelligenceError(`Write email${missing.length === 1 ? "" : "s"} ${missing.map((email) => email.step).join(", ")} before approving.`);
  let applied = 0;
  for (const email of open) {
    if (email.draft!.status === "approved") { applied += 1; continue; }
    const result = await reviewDrafts(campaignId, [leadId], email.step, "approve", actor);
    applied += result.applied;
  }
  return { applied, total: open.length };
}

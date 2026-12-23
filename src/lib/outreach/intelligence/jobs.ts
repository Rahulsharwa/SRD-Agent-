import "server-only";

import { and, asc, desc, eq, inArray, lt, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId, inOrg, runInOrganization } from "@/lib/tenancy/scope";
import { ensurePersonResearch } from "@/lib/research/run";
import { BUDGET_PAUSE_RETRY_MS, isBudgetPause } from "@/lib/api-usage/budgets";
import { outreachCampaigns, outreachGenerationJobItems as items, outreachGenerationJobs as jobs, outreachLeads, type GenerationItemStatus } from "../schema";
import { ImportedLeadError } from "@/lib/imported-leads/errors";
import { IntelligenceError, shownError } from "./errors";
import { ensureV2Research, generatePersonalized, personalizationContext, V2HeldError } from "./personalization";
import { MAX_AUTOMATIC_ATTEMPTS, nextAttemptAt } from "./policy";
import { isV2Campaign } from "../v2/version";
import { previewSelectionProblem } from "./previewRules";

/**
 * Server-side bulk work for a campaign (ADR-006 §8): writing every lead's email
 * for chosen steps, or researching its leads. A job outlives the browser tab;
 * the in-process worker runs it with a concurrency limit, retries failures
 * with the existing backoff, hands a lead that keeps failing to manual review
 * (never a generic template), and stops when cancelled. Each email still goes
 * through generatePersonalized, which holds the one claim per lead and step.
 */
export const DEFAULT_CONCURRENCY = 3;
export const MAX_CONCURRENCY = 8;
/** Leads in these sequence states can still receive a step. */
const RUNNING = ["pending", "initial_sent", "in_follow_up"] as const;
/** A running job whose heartbeat is older than this was left by a stopped process and is resumed. */
const STALE_MS = 90_000;
const HEARTBEAT_MS = 1_000;
/** At most this many generations run at once in this process, across every job. */
const PROCESS_LIMIT = Math.max(1, Number(process.env.GENERATION_PROCESS_CONCURRENCY ?? 8));

/** `preview`: sample emails for leads a person chose (V2, at most PREVIEW_LIMIT), never sendable. */
export type JobKind = "generate" | "research" | "preview";
export type JobView = Awaited<ReturnType<typeof jobView>>;

export async function startGenerationJob(campaignId: string, input: {
  kind: JobKind; steps?: number[]; leadIds?: string[]; concurrency?: number; createdBy: string | null; organizationName: string;
}) {
  const [campaign] = await db.select().from(outreachCampaigns)
    .where(and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, campaignId)));
  if (!campaign) throw new IntelligenceError("Campaign unavailable.", 404);
  const strategy = campaign.intelligence;
  if (input.kind === "preview") {
    if (!isV2Campaign(campaign)) throw new IntelligenceError("Previews are written for V2 campaigns only.");
    const problem = previewSelectionProblem(input.leadIds);
    if (problem) throw new IntelligenceError(problem, 400);
    input = { ...input, steps: [1] };
  } else if (input.kind === "generate" && isV2Campaign(campaign)) {
    // A V2 campaign's live emails are written when each is due, never all at once ahead of time.
    throw new IntelligenceError("A V2 campaign writes each email when it is due. Use Preview to see sample emails.");
  }
  if (input.kind !== "research" && !strategy?.approvedAt) throw new IntelligenceError("Approve the campaign strategy before writing emails.");
  const stepCount = strategy?.steps.length ?? 0;
  const steps = input.kind === "research" ? [0]
    : [...new Set(input.steps?.length ? input.steps : Array.from({ length: stepCount }, (_, index) => index + 1))].sort((a, b) => a - b);
  if (steps.some((step) => step < 0 || step > Math.max(stepCount, 0) || (input.kind !== "research" && step === 0))) throw new IntelligenceError("That step is not in the sequence.");
  const concurrency = Math.min(MAX_CONCURRENCY, Math.max(1, Math.round(input.concurrency ?? DEFAULT_CONCURRENCY)));

  return db.transaction(async (tx) => {
    const [active] = await tx.select({ id: jobs.id }).from(jobs)
      .where(and(inOrg(jobs), eq(jobs.campaignId, campaignId), eq(jobs.kind, input.kind), inArray(jobs.status, ["queued", "running", "cancelling"])));
    if (active) throw new IntelligenceError("This campaign already has a job of this kind running. Stop it or wait for it to finish.", 409);
    const [job] = await tx.insert(jobs).values({ organizationId: currentOrganizationId(), campaignId, kind: input.kind, status: "queued", steps, concurrency,
      createdBy: input.createdBy, organizationName: input.organizationName }).returning();
    // One item per lead and step that can still be sent; a step already sent to a lead is not written again.
    const chosen = input.leadIds ? sql`and l.id = any(${sql.param(input.leadIds)}::uuid[])` : sql``;
    const inserted = await tx.execute<{ count: number }>(sql`
      with added as (
        insert into outreach_generation_job_items (organization_id, job_id, lead_id, step)
        select ${currentOrganizationId()}::uuid, ${job!.id}::uuid, l.id, s.step
          from outreach_leads l cross join unnest(${sql.param(steps)}::int[]) as s(step)
         where l.campaign_id = ${campaignId}::uuid and l.sequence_status = any(${sql.param([...RUNNING])}::text[])
           and (s.step = 0 or l.current_step < s.step) ${chosen}
        on conflict do nothing returning 1)
      select count(*)::int as count from added`);
    const total = Number(inserted[0]?.count ?? 0);
    const [created] = await tx.update(jobs).set(total ? { total } : { total, status: "completed", finishedAt: new Date() })
      .where(eq(jobs.id, job!.id)).returning();
    return created!;
  });
}

async function counts(jobId: string) {
  const rows = await db.select({ status: items.status, count: sql<number>`count(*)::int` }).from(items)
    .where(and(inOrg(items), eq(items.jobId, jobId))).groupBy(items.status);
  const result: Record<GenerationItemStatus, number> = { pending: 0, running: 0, done: 0, review: 0, failed: 0, skipped: 0 };
  for (const row of rows) result[row.status] = Number(row.count);
  return result;
}

export async function jobView(job: typeof jobs.$inferSelect) {
  const tally = await counts(job.id);
  const [retry] = await db.select({ at: sql<Date | null>`min(${items.nextAttemptAt})` }).from(items)
    .where(and(inOrg(items), eq(items.jobId, job.id), eq(items.status, "pending"), sql`${items.attempts} > 0`));
  const errors = await db.select({ leadId: items.leadId, step: items.step, status: items.status, error: items.lastError }).from(items)
    .where(and(inOrg(items), eq(items.jobId, job.id), inArray(items.status, ["review", "failed", "skipped"]), sql`${items.lastError} is not null`))
    .orderBy(desc(items.updatedAt)).limit(8);
  return {
    id: job.id, campaignId: job.campaignId, kind: job.kind, status: job.status, steps: job.steps, concurrency: job.concurrency, total: job.total,
    counts: tally, finished: tally.done + tally.review + tally.failed + tally.skipped,
    retryAt: retry?.at ? new Date(retry.at).toISOString() : null, lastError: shownError(job.lastError),
    errors: errors.map((item) => ({ ...item, error: shownError(item.error) })),
    createdAt: job.createdAt.toISOString(), startedAt: job.startedAt?.toISOString() ?? null, finishedAt: job.finishedAt?.toISOString() ?? null,
  };
}

export async function getGenerationJob(campaignId: string, jobId?: string) {
  const [job] = await db.select().from(jobs).where(and(inOrg(jobs), eq(jobs.campaignId, campaignId), jobId ? eq(jobs.id, jobId) : undefined))
    .orderBy(desc(jobs.createdAt)).limit(1);
  return job ? jobView(job) : null;
}

/** 404 unless the campaign belongs to the current organization, so another organization's id is not answered as an empty campaign. */
export async function assertCampaign(campaignId: string) {
  const [campaign] = await db.select({ id: outreachCampaigns.id }).from(outreachCampaigns)
    .where(and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, campaignId)));
  if (!campaign) throw new IntelligenceError("Campaign unavailable.", 404);
}

/** The campaign's latest job of each kind, for the builder to resume showing progress. */
export async function campaignJobs(campaignId: string) {
  const rows = await db.selectDistinctOn([jobs.kind]).from(jobs).where(and(inOrg(jobs), eq(jobs.campaignId, campaignId)))
    .orderBy(jobs.kind, desc(jobs.createdAt));
  return Promise.all(rows.map(jobView));
}

export async function cancelGenerationJob(campaignId: string, jobId: string) {
  const [job] = await db.update(jobs).set({ status: sql`case when ${jobs.status} = 'queued' then 'cancelled' else 'cancelling' end`, updatedAt: new Date(),
    finishedAt: sql`case when ${jobs.status} = 'queued' then now() else null end` })
    .where(and(inOrg(jobs), eq(jobs.campaignId, campaignId), eq(jobs.id, jobId), inArray(jobs.status, ["queued", "running"]))).returning();
  if (!job) throw new IntelligenceError("This job has already finished.", 409);
  await db.update(items).set({ status: "skipped", lastError: "Cancelled.", updatedAt: new Date() })
    .where(and(inOrg(items), eq(items.jobId, jobId), eq(items.status, "pending")));
  return jobView(job);
}

// --- worker -------------------------------------------------------------------------

const running = new Map<string, Promise<void>>();
let inFlight = 0;
const waiters: (() => void)[] = [];
async function acquire() {
  if (inFlight < PROCESS_LIMIT) { inFlight += 1; return; }
  await new Promise<void>((resolve) => waiters.push(resolve));
}
function release() {
  const next = waiters.shift();
  if (next) next(); else inFlight -= 1;
}
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

/** Starts (or joins) a job in this process. Returns at once; the job runs in the background. */
export function kickGenerationJob(organizationId: string, jobId: string) {
  if (!running.has(jobId)) {
    const run = runInOrganization(organizationId, () => processJob(jobId))
      .catch((error: unknown) => console.error("[generation-jobs] job stopped:", error instanceof Error ? error.message : "unknown error"))
      .finally(() => running.delete(jobId));
    running.set(jobId, run);
  }
  return running.get(jobId)!;
}

/**
 * Called by the internal scheduler each tick: resumes queued jobs and running
 * jobs whose process stopped (stale heartbeat). Does not wait for them.
 */
export async function resumeGenerationJobs() {
  const stale = new Date(Date.now() - STALE_MS);
  const rows = await db.select({ id: jobs.id, organizationId: jobs.organizationId }).from(jobs)
    .where(or(eq(jobs.status, "queued"), and(inArray(jobs.status, ["running", "cancelling"]), or(sql`${jobs.heartbeatAt} is null`, lt(jobs.heartbeatAt, stale)))))
    .orderBy(asc(jobs.createdAt)).limit(10);
  for (const row of rows) if (!running.has(row.id)) void kickGenerationJob(row.organizationId, row.id);
  return rows.length;
}

/** Runs one job to the end in the current organization. Exported for tests; production goes through kickGenerationJob. */
export async function processJob(jobId: string) {
  const stale = new Date(Date.now() - STALE_MS);
  // Take ownership: queued, or running with a stale heartbeat (another process stopped).
  const [job] = await db.update(jobs).set({ status: sql`case when ${jobs.status} = 'cancelling' then 'cancelling' else 'running' end`,
    heartbeatAt: new Date(), startedAt: sql`coalesce(${jobs.startedAt}, now())`, updatedAt: new Date() })
    .where(and(inOrg(jobs), eq(jobs.id, jobId), or(eq(jobs.status, "queued"),
      and(inArray(jobs.status, ["running", "cancelling"]), or(sql`${jobs.heartbeatAt} is null`, lt(jobs.heartbeatAt, stale)))))).returning();
  if (!job) return;
  // Items a stopped process left mid-run go back to the queue.
  await db.update(items).set({ status: "pending", updatedAt: new Date() }).where(and(inOrg(items), eq(items.jobId, jobId), eq(items.status, "running")));

  const controller = new AbortController();
  // The heartbeat also watches for a cancel request and aborts in-flight writes.
  const beat = setInterval(() => {
    void db.update(jobs).set({ heartbeatAt: new Date() }).where(and(inOrg(jobs), eq(jobs.id, jobId))).returning({ status: jobs.status })
      .then(([row]) => { if (!row || row.status === "cancelling" || row.status === "cancelled") controller.abort(); })
      .catch(() => undefined);
  }, HEARTBEAT_MS);
  if (job.status === "cancelling") controller.abort();

  try {
    await Promise.all(Array.from({ length: job.concurrency }, () => worker(job, controller.signal)));
  } finally {
    clearInterval(beat);
  }
  // A cancel can land between heartbeats: the stored status decides, not only this process's signal.
  const [latest] = await db.select({ status: jobs.status }).from(jobs).where(and(inOrg(jobs), eq(jobs.id, jobId)));
  const cancelled = controller.signal.aborted || latest?.status === "cancelling" || latest?.status === "cancelled";
  if (cancelled) {
    await db.update(items).set({ status: "skipped", lastError: "Cancelled.", updatedAt: new Date() })
      .where(and(inOrg(items), eq(items.jobId, jobId), inArray(items.status, ["pending", "running"])));
  }
  await db.update(jobs).set({ status: cancelled ? "cancelled" : "completed", finishedAt: new Date(), heartbeatAt: new Date(), updatedAt: new Date() })
    .where(and(inOrg(jobs), eq(jobs.id, jobId)));
}

async function claim(jobId: string) {
  const rows = await db.execute<{ leadId: string; step: number; attempts: number }>(sql`
    update outreach_generation_job_items set status = 'running', attempts = attempts + 1, updated_at = now()
     where (job_id, lead_id, step) in (
       select job_id, lead_id, step from outreach_generation_job_items
        where organization_id = ${currentOrganizationId()}::uuid and job_id = ${jobId}::uuid and status = 'pending' and next_attempt_at <= now()
        order by step, next_attempt_at limit 1 for update skip locked)
    returning lead_id as "leadId", step, attempts`);
  return rows[0] ?? null;
}

async function nextWake(jobId: string) {
  const [row] = await db.select({ pending: sql<number>`count(*) filter (where ${items.status} = 'pending')::int`,
    running: sql<number>`count(*) filter (where ${items.status} = 'running')::int`, next: sql<Date | null>`min(${items.nextAttemptAt}) filter (where ${items.status} = 'pending')` })
    .from(items).where(and(inOrg(items), eq(items.jobId, jobId)));
  if (!row || (!Number(row.pending) && !Number(row.running))) return null;
  return row.next ? Math.max(250, Math.min(5_000, new Date(row.next).getTime() - Date.now())) : 1_000;
}

async function settle(jobId: string, leadId: string, step: number, status: GenerationItemStatus, error: string | null, retryAt?: Date) {
  await db.update(items).set({ status, lastError: error?.slice(0, 500) ?? null, updatedAt: new Date(), ...(retryAt ? { nextAttemptAt: retryAt } : {}) })
    .where(and(inOrg(items), eq(items.jobId, jobId), eq(items.leadId, leadId), eq(items.step, step)));
}

async function worker(job: typeof jobs.$inferSelect, signal: AbortSignal) {
  while (!signal.aborted) {
    const item = await claim(job.id);
    if (!item) {
      const wait = await nextWake(job.id);
      if (wait === null) return;
      await sleep(wait, signal);
      continue;
    }
    await acquire();
    try {
      const outcome = job.kind === "research" ? await researchItem(job, item.leadId, signal) : await generateItem(job, item.leadId, item.step, signal);
      await settle(job.id, item.leadId, item.step, outcome.status, outcome.error);
    } catch (error) {
      if (signal.aborted) { await settle(job.id, item.leadId, item.step, "skipped", "Cancelled."); continue; }
      const message = itemErrorMessage(error, job.kind);
      // Another writer holds this lead's claim, or an API usage budget paused AI calls:
      // check again later without counting it as a failure.
      const paused = isBudgetPause(error);
      if (paused || (error instanceof IntelligenceError && error.status === 409)) {
        await db.update(items).set({
          status: "pending", attempts: sql`${items.attempts} - 1`, updatedAt: new Date(),
          nextAttemptAt: new Date(Date.now() + (paused ? BUDGET_PAUSE_RETRY_MS : 15_000)),
          ...(paused ? { lastError: "Paused by an API usage budget. Raise it on API Usage; this resumes on its own." } : {}),
        }).where(and(inOrg(items), eq(items.jobId, job.id), eq(items.leadId, item.leadId), eq(items.step, item.step)));
        continue;
      }
      const retryAt = nextAttemptAt(item.attempts);
      if (retryAt) await settle(job.id, item.leadId, item.step, "pending", message, retryAt);
      // Out of automatic attempts: a person decides (the lead is held for review, never sent a template).
      else await settle(job.id, item.leadId, item.step, job.kind === "research" ? "failed" : "review", message);
    } finally {
      release();
    }
  }
}

/** What a person may read about a failed item: our own messages as written, anything else (a database or
 * network error, whose text can hold a query) as a plain sentence, with the detail kept in the server log. */
export function itemErrorMessage(error: unknown, kind: string) {
  if (error instanceof IntelligenceError || error instanceof ImportedLeadError || error instanceof V2HeldError) return error.message;
  console.error(`[generation-jobs] ${kind} item failed:`, error instanceof Error ? error.message : error);
  return kind === "research" ? "Research could not finish. It will be tried again." : "The email could not be written. It will be tried again.";
}

async function generateItem(job: typeof jobs.$inferSelect, leadId: string, step: number, signal: AbortSignal): Promise<{ status: GenerationItemStatus; error: string | null }> {
  const context = await personalizationContext(job.campaignId, leadId, step, job.kind === "preview" ? "preview" : "live");
  if (context.lead.currentStep >= step) return { status: "skipped", error: "Already sent." };
  if (context.draft) return { status: context.draft.status === "needs_review" ? "review" : "done", error: null };
  if (context.v2?.previewDraft) return { status: "done", error: null };
  if (context.v2?.declined) return { status: "review", error: context.v2.declined.lastError ?? "Held by the agent." };
  if (!context.eligible) return { status: "skipped", error: "Not eligible: check the email, suppression and do-not-contact." };
  if (!context.ready) throw new IntelligenceError("Publish the agent prompt and approve the organization profile first.");
  if (context.failures >= MAX_AUTOMATIC_ATTEMPTS) return { status: "review", error: context.lastError ?? "Failed repeatedly; waiting for a person." };
  try {
    const draft = await generatePersonalized(context, "all", job.organizationName, signal);
    return { status: draft.status === "needs_review" ? "review" : "done", error: null };
  } catch (error) {
    // A V2 agent decision (research held, email declined) is a person's, never retried.
    if (error instanceof V2HeldError) return { status: "review", error: error.message };
    throw error;
  }
}

async function researchItem(job: typeof jobs.$inferSelect, leadId: string, signal: AbortSignal): Promise<{ status: GenerationItemStatus; error: string | null }> {
  const [lead] = await db.select({ personId: outreachLeads.personId }).from(outreachLeads)
    .innerJoin(outreachCampaigns, and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, outreachLeads.campaignId)))
    .where(and(eq(outreachLeads.id, leadId), eq(outreachLeads.campaignId, job.campaignId)));
  if (!lead?.personId) return { status: "skipped", error: "Lead unavailable." };
  // Research once: a person already researched (by discovery, an import or another campaign) is not researched again.
  const research = await ensurePersonResearch(lead.personId, job.organizationName, signal);
  const context = await personalizationContext(job.campaignId, leadId, 1).catch(() => null);
  if (context?.v2) {
    // V2: Agent 01 turns the person's research into this enrollment's plan (the step-0 row).
    if (!context.eligible) return { status: "skipped", error: "Not eligible: check the email, suppression and do-not-contact." };
    if (!context.v2.researchPrompt) throw new IntelligenceError("Publish the V2 Research agent prompt first.");
    try {
      await ensureV2Research(context, job.organizationName, signal);
      return { status: "done", error: null };
    } catch (error) {
      if (error instanceof V2HeldError) return { status: "review", error: error.message };
      throw error;
    }
  }
  return { status: research?.verification === "verified" ? "done" : "review", error: research?.notes[0] ?? null };
}

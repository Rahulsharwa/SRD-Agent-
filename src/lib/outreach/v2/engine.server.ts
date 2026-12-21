import "server-only";
/**
 * Agents 01–03 on the existing runner (prepareLeadAgent): the record is built
 * from trusted rows, the package's Draft-07 schema and the V2 semantic checks
 * gate every output, and research is stored as the enrollment's step-0 draft
 * row. Research is never an email: every email reader filters `step >= 1`.
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { prepareLeadAgent } from "@/lib/imported-leads/model";
import { ImportedLeadError } from "@/lib/imported-leads/errors";
import { agentOutputContract } from "@/lib/agent-prompts/outputContract";
import { v2Agents, type V2AgentId } from "@/lib/agent-prompts/v2/agents";
import { getPrompt } from "@/lib/observability/langfuse";
import { withApiUsage } from "@/lib/api-usage/track";
import { mailboxes, outreachCampaigns, outreachEmailDrafts, outreachEmails } from "../schema";
import { emailitConnections } from "../emailit/schema";
import { MAX_AUTOMATIC_ATTEMPTS, nextAttemptAt } from "../intelligence/policy";
import { IntelligenceError } from "../intelligence/errors";
import { FIRST_TOUCH_TEMPLATE, FOLLOW_UP_RULES } from "./format";
import { storableV2Output } from "./persist";
import { validateV2Output } from "./validate";
import { mergeRewrite, stepForSequence, validateV2Sequence, type V2SequenceEmail, type V2SequenceOutput } from "./sequence";
import type { V2Output, V2Record } from "./types";
import type { SentEmail } from "./record";

type Campaign = typeof outreachCampaigns.$inferSelect;
type DraftRow = typeof outreachEmailDrafts.$inferSelect;
const CLAIM_EXPIRY_MS = 3 * 60_000;

/** A sender the campaign may actually send from: a verified Emailit connection, or a connected Gmail mailbox it may use. */
export async function campaignSenderVerified(campaign: Pick<Campaign, "emailitMailboxId" | "mailboxIds">) {
  if (campaign.emailitMailboxId) {
    const [row] = await db.select({ status: mailboxes.status, api: emailitConnections.apiVerified, sending: emailitConnections.sendingVerified })
      .from(emailitConnections).innerJoin(mailboxes, eq(emailitConnections.mailboxId, mailboxes.id))
      .where(and(inOrg(mailboxes), eq(mailboxes.id, campaign.emailitMailboxId)));
    return Boolean(row && row.status === "connected" && row.api && row.sending);
  }
  const rows = await db.select({ id: mailboxes.id }).from(mailboxes).where(and(inOrg(mailboxes), eq(mailboxes.provider, "gmail"), eq(mailboxes.status, "connected"),
    campaign.mailboxIds?.length ? inArray(mailboxes.id, campaign.mailboxIds) : undefined)).limit(1);
  return rows.length > 0;
}

/** Sent steps (≥ 1) of an enrollment, oldest first, for the record's history and thread headers. */
export async function sentHistory(leadId: string): Promise<SentEmail[]> {
  const rows = await db.select().from(outreachEmails)
    .where(and(eq(outreachEmails.leadId, leadId), eq(outreachEmails.status, "sent"), sql`${outreachEmails.stepNumber} >= 1`))
    .orderBy(outreachEmails.stepNumber);
  return rows.map((row) => ({ stepNumber: row.stepNumber, subject: row.subject, body: row.body, sentAt: row.sentAt,
    providerId: row.gmailMessageId ?? row.emailitMessageId, messageId: row.messageId, threadId: row.threadId }));
}

export async function hasUnsettledSend(leadId: string) {
  const [row] = await db.select({ id: outreachEmails.id }).from(outreachEmails)
    .where(and(eq(outreachEmails.leadId, leadId), inArray(outreachEmails.status, ["scheduled", "uncertain", "manual_review"]))).limit(1);
  return Boolean(row);
}

/** The enrollment's research row (step 0) that is live: ready or held for review. Research-only accessor. */
export async function researchDraftFor(leadId: string): Promise<DraftRow | null> {
  const [row] = await db.select().from(outreachEmailDrafts).where(and(inOrg(outreachEmailDrafts), eq(outreachEmailDrafts.leadId, leadId),
    eq(outreachEmailDrafts.step, 0), inArray(outreachEmailDrafts.status, ["ready", "needs_review"]))).limit(1);
  return row ?? null;
}

/** The step-0 research rows of a lead that failed for this key, newest first. */
async function researchFailures(leadId: string, key: string) {
  return db.select().from(outreachEmailDrafts).where(and(inOrg(outreachEmailDrafts), eq(outreachEmailDrafts.leadId, leadId),
    eq(outreachEmailDrafts.step, 0), eq(outreachEmailDrafts.status, "failed"), eq(outreachEmailDrafts.cacheKey, key)))
    .orderBy(desc(outreachEmailDrafts.updatedAt)).limit(5);
}

export type V2RunResult = { output: V2Output; warnings: string[]; info: { model: string | null; agentPromptVersion: number | null; profileVersion: number | null; executionId: string | null; taskPromptVersion: number | null } };

/** One V2 agent run on a record. Schema (ajv) and semantic checks run inside the runner, so an invalid output is retried, then refused. */
export async function runV2Agent(agent: V2AgentId, record: V2Record, organization: string, personId: string, signal: AbortSignal,
  options: { instruction?: string | null } = {}): Promise<V2RunResult> {
  const instruction = options.instruction?.trim() || "";
  const [run, task] = await Promise.all([prepareLeadAgent(agent, organization, personId, signal), getPrompt("outreach/v2-task", {
    agent: v2Agents[agent].label, firstTouch: agent === "v2FirstTouch", firstTouchFormat: FIRST_TOUCH_TEMPLATE,
    followUp: agent === "v2FollowUp", followUpSequence: record.state.sequence ?? "", followUpRules: FOLLOW_UP_RULES, instruction })]);
  let warnings: string[] = [];
  let info: Parameters<Parameters<typeof run>[0]>[1] | null = null;
  const output = await withApiUsage({ campaignId: record.identity.campaign_id ?? undefined }, () => run((infer, meta) => {
    info = meta;
    return infer({
      contract: agentOutputContract(agent),
      tool: `submit_${agent}`,
      instructions: task.text,
      input: record,
      validate: (value) => {
        const result = validateV2Output(agent, value as V2Output, record);
        if (!result.ok) throw new Error(`Fix these and return the whole object again: ${result.errors.join(" ")}`);
        warnings = result.warnings;
      },
    });
  })) as V2Output;
  const meta = info as Parameters<Parameters<typeof run>[0]>[1] | null;
  return { output, warnings, info: { model: meta?.model ?? null, agentPromptVersion: meta?.agentPromptVersion ?? null, profileVersion: meta?.profileVersion ?? null,
    executionId: meta?.executionId ?? null, taskPromptVersion: task.version ?? null } };
}

export type SequenceRewrite = { sequence: number; instruction: string | null; current: (V2SequenceEmail | null)[] };

/**
 * One Agent 05 run: the whole sequence, or — with `rewrite` — one email with
 * the other four given as context and kept exactly as they were. The schema,
 * the sequence rules and every email's Agent 02/03 checks run inside the
 * runner, so an invalid sequence is retried, then refused.
 */
export async function runV2Sequence(record: V2Record, organization: string, personId: string, signal: AbortSignal, rewrite?: SequenceRewrite) {
  const [run, task] = await Promise.all([prepareLeadAgent("v2Sequence", organization, personId, signal), getPrompt("outreach/v2-sequence-task", rewrite
    ? { rewrite: true, rewriteStep: stepForSequence(rewrite.sequence), rewriteSequence: rewrite.sequence, instruction: rewrite.instruction?.trim() || "make it clearer and more specific to this person." }
    : { rewrite: false })]);
  let warnings: string[] = [];
  let merged: V2SequenceOutput | null = null;
  let info: Parameters<Parameters<typeof run>[0]>[1] | null = null;
  const input = rewrite ? { ...record, rewrite: { sequence: rewrite.sequence, instruction: rewrite.instruction,
    current_emails: rewrite.current.filter((email): email is V2SequenceEmail => email !== null)
      .map(({ Sequence, angle, Subject, Body_Text }) => ({ Sequence, angle, Subject, Body_Text })) } } : record;
  await withApiUsage({ campaignId: record.identity.campaign_id ?? undefined }, () => run((infer, meta) => {
    info = meta;
    return infer({
      contract: agentOutputContract("v2Sequence"),
      tool: "submit_v2Sequence",
      instructions: task.text,
      input,
      validate: (value) => {
        const output = value as V2SequenceOutput;
        const candidate = rewrite && output.action === "draft_sequence" ? mergeRewrite(output, rewrite.sequence, rewrite.current) : output;
        const result = validateV2Sequence(candidate, record, rewrite ? { only: rewrite.sequence } : {});
        if (!result.ok) throw new Error(`Fix these and return the whole object again: ${result.errors.join(" ")}`);
        warnings = result.warnings;
        merged = candidate;
      },
    });
  }));
  const meta = info as Parameters<Parameters<typeof run>[0]>[1] | null;
  return { output: merged! as V2SequenceOutput, warnings, info: { model: meta?.model ?? null, agentPromptVersion: meta?.agentPromptVersion ?? null,
    profileVersion: meta?.profileVersion ?? null, executionId: meta?.executionId ?? null, taskPromptVersion: task.version ?? null } };
}

/**
 * Runs Agent 01 for an enrollment and stores the result as its step-0 row:
 * `ready` for research_ready, `needs_review` for any other decision (held,
 * research needed, stop, human review). One run per lead at a time (the
 * generating claim); a failure is retried with the usual backoff.
 */
export async function runV2Research(input: {
  campaignId: string; leadId: string; personId: string; key: string; strategyRevision: number; record: V2Record; organization: string; signal: AbortSignal;
}): Promise<DraftRow> {
  const scope = and(inOrg(outreachEmailDrafts), eq(outreachEmailDrafts.leadId, input.leadId), eq(outreachEmailDrafts.step, 0));
  const claimId = randomUUID();
  const failures = await researchFailures(input.leadId, input.key);
  // The usual backoff, then a person: research is never retried in a tight loop.
  if (failures.length >= MAX_AUTOMATIC_ATTEMPTS) throw new IntelligenceError(`Research failed ${failures.length} times; a person must look at it (${failures[0]?.lastError ?? "no detail"}).`, 422);
  if (failures[0]?.nextAttemptAt && failures[0].nextAttemptAt > new Date()) throw new IntelligenceError("Research will be retried shortly.", 409);
  let claimed = false;
  for (let attempt = 0; attempt < 2 && !claimed; attempt += 1) {
    const [row] = await db.insert(outreachEmailDrafts).values({ organizationId: currentOrganizationId(), id: claimId, campaignId: input.campaignId,
      leadId: input.leadId, step: 0, strategyRevision: input.strategyRevision, cacheKey: input.key, status: "generating", attempts: failures.length + 1, agent: "v2Research",
    }).onConflictDoNothing().returning({ id: outreachEmailDrafts.id });
    if (row) { claimed = true; break; }
    const expired = await db.update(outreachEmailDrafts).set({ status: "failed", lastError: "Research did not finish.", updatedAt: new Date() })
      .where(and(scope, eq(outreachEmailDrafts.status, "generating"), lt(outreachEmailDrafts.updatedAt, new Date(Date.now() - CLAIM_EXPIRY_MS))))
      .returning({ id: outreachEmailDrafts.id });
    if (!expired.length) break;
  }
  if (!claimed) throw new IntelligenceError("This lead is already being researched.", 409);

  try {
    const { output, warnings, info } = await runV2Agent("v2Research", input.record, input.organization, input.personId, input.signal);
    const ready = output.action === "research_ready";
    return await db.transaction(async (tx) => {
      const now = new Date();
      await tx.update(outreachEmailDrafts).set({ status: "superseded", updatedAt: now })
        .where(and(scope, inArray(outreachEmailDrafts.status, ["ready", "needs_review"])));
      const [row] = await tx.update(outreachEmailDrafts).set({
        status: ready ? "ready" : "needs_review", agentOutput: { ...storableV2Output(output), warnings } as never,
        lastError: ready ? null : `${output.action}: ${output.reason_code}`.slice(0, 500), generatedAt: now, updatedAt: now, nextAttemptAt: null, ...info,
      }).where(and(eq(outreachEmailDrafts.id, claimId), eq(outreachEmailDrafts.status, "generating"))).returning();
      if (!row) throw new IntelligenceError("This research run was replaced.", 409);
      return row;
    });
  } catch (error) {
    const message = error instanceof IntelligenceError || error instanceof ImportedLeadError ? error.message : "The research agent gave no valid result.";
    await db.update(outreachEmailDrafts).set(input.signal.aborted ? { status: "superseded", lastError: "Cancelled.", updatedAt: new Date() } : {
      status: "failed", lastError: message.slice(0, 500), nextAttemptAt: nextAttemptAt(failures.length + 1), updatedAt: new Date(),
    }).where(and(eq(outreachEmailDrafts.id, claimId), eq(outreachEmailDrafts.status, "generating")));
    throw error;
  }
}

/** Research the record may use: current for this key, and research_ready. */
export function usableResearch(row: DraftRow | null, key: string) {
  if (!row || row.cacheKey !== key || row.status !== "ready") return null;
  const output = row.agentOutput as { action?: string; research?: unknown } | null;
  return output?.action === "research_ready" ? output.research ?? null : null;
}

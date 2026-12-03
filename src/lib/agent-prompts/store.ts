import "server-only";

import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import type { AgentId, PromptDraft } from "./config";
import { agentPromptRuns as runs, agentPromptVersions as versions } from "./schema";

export class PromptConflict extends Error {}
export class PromptNotFound extends Error {}

const promptScope = (agent: AgentId) => and(inOrg(versions), eq(versions.agent, agent));
const exactVersion = (agent: AgentId, version: number) => and(promptScope(agent), eq(versions.version, version));

function toRevision(row: typeof versions.$inferSelect) {
  const { version, systemPrompt, userPrompt, summary, createdAt, approvedAt, publishedAt } = row;
  return {
    version, systemPrompt, userPrompt, summary,
    createdAt: createdAt.toISOString(), approvedAt: approvedAt?.toISOString() ?? null,
    publishedAt: publishedAt?.toISOString() ?? null,
  };
}
export type PromptRevision = ReturnType<typeof toRevision>;

export async function promptVersion(agent: AgentId, version: number) {
  const [row] = await db.select().from(versions).where(exactVersion(agent, version));
  return row ? toRevision(row) : null;
}

export async function currentPublishedPrompt(agent: AgentId) {
  const [row] = await db.select().from(versions).where(and(promptScope(agent), isNotNull(versions.publishedAt)))
    .orderBy(desc(versions.publishedAt), desc(versions.version)).limit(1);
  return row ? toRevision(row) : null;
}

export async function promptWorkspace(agent: AgentId) {
  const [history, current, published, historyRuns] = await Promise.all([
    db.select({
      version: versions.version, summary: versions.summary, createdAt: versions.createdAt,
      approvedAt: versions.approvedAt, publishedAt: versions.publishedAt,
    }).from(versions).where(promptScope(agent)).orderBy(desc(versions.version)).limit(25),
    db.select().from(versions).where(promptScope(agent)).orderBy(desc(versions.version)).limit(1),
    currentPublishedPrompt(agent),
    db.select({
      id: runs.id, purpose: runs.purpose, model: runs.model, status: runs.status,
      promptVersion: runs.promptVersion, profileVersion: runs.profileVersion,
      startedAt: runs.startedAt, finishedAt: runs.finishedAt,
    }).from(runs).where(and(inOrg(runs), eq(runs.agent, agent))).orderBy(desc(runs.startedAt)).limit(15),
  ]);
  return {
    current: current[0] ? toRevision(current[0]) : null,
    publishedVersion: published?.version ?? null,
    history: history.map((row) => ({
      ...row, createdAt: row.createdAt.toISOString(), approvedAt: row.approvedAt?.toISOString() ?? null,
      publishedAt: row.publishedAt?.toISOString() ?? null,
    })),
    runs: historyRuns.map((run) => ({ ...run, startedAt: run.startedAt.toISOString(), finishedAt: run.finishedAt?.toISOString() ?? null })),
  };
}
export type PromptWorkspace = Awaited<ReturnType<typeof promptWorkspace>>;

export async function createPromptDraft(agent: AgentId, baseVersion: number, draft: PromptDraft, userId: string) {
  const [latest] = await db.select({ version: versions.version }).from(versions).where(promptScope(agent))
    .orderBy(desc(versions.version)).limit(1);
  if ((latest?.version ?? 0) !== baseVersion) throw new PromptConflict("A newer draft exists. Reload before saving.");
  const [created] = await db.insert(versions).values({
    organizationId: currentOrganizationId(), agent, version: baseVersion + 1, ...draft, createdBy: userId,
  }).onConflictDoNothing().returning();
  if (!created) throw new PromptConflict("A newer draft exists. Reload before saving.");
  return toRevision(created);
}

export async function restorePromptDraft(agent: AgentId, baseVersion: number, version: number, userId: string) {
  const previous = await promptVersion(agent, version);
  if (!previous) throw new PromptNotFound("No such prompt version.");
  const { systemPrompt, userPrompt } = previous;
  return createPromptDraft(agent, baseVersion, { systemPrompt, userPrompt, summary: `Restored version ${version}` }, userId);
}

export async function approvePromptVersion(agent: AgentId, version: number, userId: string) {
  const [saved] = await db.update(versions).set({ approvedAt: new Date(), approvedBy: userId })
    .where(and(exactVersion(agent, version), isNull(versions.approvedAt))).returning();
  if (!saved) throw new PromptConflict("This version is already approved or unavailable.");
  return toRevision(saved);
}

export async function publishPromptVersion(agent: AgentId, version: number, userId: string) {
  const [saved] = await db.update(versions).set({ publishedAt: new Date(), publishedBy: userId })
    .where(and(exactVersion(agent, version), isNotNull(versions.approvedAt), isNull(versions.publishedAt))).returning();
  if (!saved) throw new PromptConflict("Choose an approved, unpublished version.");
  return toRevision(saved);
}

export async function startPromptRun(input: Pick<typeof runs.$inferInsert, "id" | "agent" | "purpose" | "promptVersion" | "profileVersion" | "model">) {
  await db.insert(runs).values({ ...input, organizationId: currentOrganizationId(), status: "running" });
}

export async function finishPromptRun(id: string, status: "succeeded" | "failed", model?: string) {
  await db.update(runs).set({ status, ...(model ? { model } : {}), finishedAt: new Date() }).where(and(inOrg(runs), eq(runs.id, id)));
}

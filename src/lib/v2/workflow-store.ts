import "server-only";

import { and, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { agentWorkflowVersions } from "./schema";
import { starterWorkflow } from "./workflow-templates";
import type { AgentId, WorkflowDocument, WorkflowGraph, WorkflowStatus } from "./workflow";

export class WorkflowConflict extends Error {}

const forAgent = (agent: AgentId) => and(inOrg(agentWorkflowVersions), eq(agentWorkflowVersions.agentId, agent));

export async function workflowDocument(agent: AgentId): Promise<WorkflowDocument> {
  const scope = forAgent(agent);
  const [latest, history, published] = await Promise.all([
    db.select().from(agentWorkflowVersions).where(scope).orderBy(desc(agentWorkflowVersions.version)).limit(1),
    db.select({ version: agentWorkflowVersions.version, status: agentWorkflowVersions.status, createdAt: agentWorkflowVersions.createdAt })
      .from(agentWorkflowVersions).where(scope).orderBy(desc(agentWorkflowVersions.version)).limit(30),
    db.select({ version: agentWorkflowVersions.version }).from(agentWorkflowVersions)
      .where(and(scope, eq(agentWorkflowVersions.status, "published"))).orderBy(desc(agentWorkflowVersions.version)).limit(1),
  ]);
  const current = latest[0];
  return {
    graph: current?.graph ?? starterWorkflow(agent), version: current?.version ?? 0, status: current?.status ?? "draft",
    createdAt: current?.createdAt.toISOString() ?? null, publishedVersion: published[0]?.version ?? null,
    history: history.map((item) => ({ ...item, createdAt: item.createdAt.toISOString() })),
  };
}

export async function workflowVersion(agent: AgentId, version: number) {
  const [row] = await db.select({ graph: agentWorkflowVersions.graph }).from(agentWorkflowVersions)
    .where(and(forAgent(agent), eq(agentWorkflowVersions.version, version)));
  return row?.graph ?? null;
}

export async function saveWorkflow(agent: AgentId, baseVersion: number, graph: WorkflowGraph, status: WorkflowStatus) {
  const [latest] = await db.select({ version: agentWorkflowVersions.version })
    .from(agentWorkflowVersions).where(forAgent(agent)).orderBy(desc(agentWorkflowVersions.version)).limit(1);
  if ((latest?.version ?? 0) !== baseVersion) throw new WorkflowConflict("A newer version is saved. Reload before trying again.");
  const [created] = await db.insert(agentWorkflowVersions).values({
    organizationId: currentOrganizationId(), agentId: agent, version: baseVersion + 1, status, graph,
  }).onConflictDoNothing().returning({ version: agentWorkflowVersions.version });
  if (!created) throw new WorkflowConflict("A newer version is saved. Reload before trying again.");
  return workflowDocument(agent);
}

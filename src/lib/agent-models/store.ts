import "server-only";

import { and, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { getByokSettings } from "@/lib/ai/byok";
import { getAiCredentials } from "@/lib/ai/connections";
import { OPENROUTER_MANAGED_PROVIDER, selectionKey } from "@/lib/ai/openrouter-types";
import { listOpenRouterByokCatalogCached, listOpenRouterManagedCatalog } from "@/lib/ai/server/openrouter";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { DEFAULT_AGENT_MODEL_CONFIG, type AgentModelConfig, type AgentModelRole } from "./config";
import { agentModelVersions } from "./schema";

export class AgentModelConflict extends Error {}
export class AgentModelValidationError extends Error {}

export async function agentModelChoices() {
  const settings = await getByokSettings();
  if (!settings.connectionId) return [];
  const managed = settings.providers.includes(OPENROUTER_MANAGED_PROVIDER);
  const credentials = managed ? null : await getAiCredentials(settings.connectionId);
  if (!managed && !credentials?.managementKey) return [];
  const groups = managed ? await listOpenRouterManagedCatalog() : await listOpenRouterByokCatalogCached(credentials!.managementKey);
  return groups.flatMap((group) => group.models.filter((model) =>
    settings.modelsByProvider[group.slug]?.includes(model.id)
    && model.outputModalities?.includes("text")
    && model.supportedParameters?.includes("tools"),
  ).map((model) => ({ ...model, provider: group.slug, providerName: group.name })));
}

export type AgentModelChoice = Awaited<ReturnType<typeof agentModelChoices>>[number];

export async function agentModelHistory(agent: AgentModelRole) {
  const rows = await db.select({
    version: agentModelVersions.version, settings: agentModelVersions.settings, savedAt: agentModelVersions.savedAt,
  }).from(agentModelVersions)
    .where(and(inOrg(agentModelVersions), eq(agentModelVersions.agent, agent)))
    .orderBy(desc(agentModelVersions.version)).limit(25);
  return rows.map((row) => ({ ...row, savedAt: row.savedAt.toISOString() }));
}

export type AgentModelHistory = Awaited<ReturnType<typeof agentModelHistory>>;

export async function agentModelSettings(agent: AgentModelRole) {
  const [current] = await agentModelHistory(agent);
  return current?.settings ?? DEFAULT_AGENT_MODEL_CONFIG;
}

export async function saveAgentModels(agent: AgentModelRole, baseVersion: number, settings: AgentModelConfig, userId: string) {
  const [current] = await agentModelHistory(agent);
  if ((current?.version ?? 0) !== baseVersion) throw new AgentModelConflict("A newer configuration was saved. Reload before retrying.");

  const choices = await agentModelChoices();
  const byKey = new Map(choices.map((model) => [selectionKey({ provider: model.provider, modelId: model.id }), model]));
  const routes = [settings.primary, settings.alternative, settings.fallback];
  if (routes.some((model) => model && !byKey.has(selectionKey(model)))) {
    throw new AgentModelValidationError("Select a tool-capable text model enabled in AI provider settings.");
  }
  const [saved] = await db.insert(agentModelVersions).values({
    organizationId: currentOrganizationId(), agent, version: baseVersion + 1, settings, savedBy: userId,
  }).onConflictDoNothing().returning();
  if (!saved) throw new AgentModelConflict("A newer configuration was saved. Reload before retrying.");
  return { version: saved.version, settings: saved.settings, savedAt: saved.savedAt.toISOString() };
}

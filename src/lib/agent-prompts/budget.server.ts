import "server-only";

import { agentModelChoices, agentModelSettings } from "@/lib/agent-models/store";
import { getByokSettings } from "@/lib/ai/byok";
import { selectionKey } from "@/lib/ai/openrouter-types";
import { estimateTokens, routeBudget, RUN_INPUT_ALLOWANCE_TOKENS, type RouteBudget } from "./budget";
import { agentOutputTokens, modelRoleFor, type AgentId } from "./config";
import { buildAgentRequest } from "./request";

export type PromptRouteBudget = RouteBudget & { route: "primary" | "fallback" | "alternative"; model: string };

/**
 * The estimated size of a prompt against every configured route. Publishing
 * is refused when any configured route would overflow; a run skips such a
 * route anyway, but a version that only fits some models is a trap.
 */
export async function promptRouteBudgets(agent: AgentId, prompt: { systemPrompt: string; userPrompt: string }) {
  const [config, choices, settings] = await Promise.all([agentModelSettings(modelRoleFor(agent)), agentModelChoices(), getByokSettings()]);
  const request = buildAgentRequest({ prompt, organizationName: "Organization", now: new Date(), input: {} });
  const promptTokens = estimateTokens(request.editableInstructions, request.userPrompt) + RUN_INPUT_ALLOWANCE_TOKENS;
  const routes = [["primary", config.primary ?? settings.defaultModel], ["fallback", config.fallback], ["alternative", config.alternative]] as const;
  return routes.flatMap(([route, selection]) => {
    if (!selection) return [];
    const model = choices.find((choice) => selectionKey({ provider: choice.provider, modelId: choice.id }) === selectionKey(selection));
    return [{ route, model: selection.modelId, ...routeBudget({ contextLength: model?.context_length, maxOutputTokens: agentOutputTokens(agent, config.maxOutputTokens), promptTokens }) }];
  });
}

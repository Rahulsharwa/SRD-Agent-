import "server-only";

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { agentModelChoices, agentModelSettings } from "@/lib/agent-models/store";
import { agentOutputTokens, agentRequestTimeoutMs, modelRoleFor, type AgentId } from "@/lib/agent-prompts/config";
import { estimateTokens, PromptBudgetExceeded, routeBudget } from "@/lib/agent-prompts/budget";
import { zodContract, type OutputContract } from "@/lib/agent-prompts/contract";
import { buildAgentRequest } from "@/lib/agent-prompts/request";
import { currentPublishedPrompt, finishPromptRun, startPromptRun } from "@/lib/agent-prompts/store";
import { getByokSettings } from "@/lib/ai/byok";
import { OPENROUTER_MANAGED_PROVIDER, selectionKey } from "@/lib/ai/openrouter-types";
import { getOpenRouterRuntime } from "@/lib/ai/server/runtime";
import { completeStructuredWithOpenRouter, StructuredProviderResponseError } from "@/lib/ai/server/structuredCompletion";
import { ApiBudgetExceeded } from "@/lib/api-usage/budgets";
import { withApiUsage } from "@/lib/api-usage/track";
import { approvedOrganizationProfile } from "@/lib/organization-intelligence/store";
import { getPrompt } from "@/lib/observability/langfuse";
import { ImportedLeadError } from "./errors";

export async function prepareLeadAgent(agent: AgentId, organizationName: string, leadId: string, signal: AbortSignal) {
  const [prompt, profile, config] = await Promise.all([currentPublishedPrompt(agent), approvedOrganizationProfile(), agentModelSettings(modelRoleFor(agent))]);
  if (!prompt) throw new ImportedLeadError("Publish the agent prompt in Agent Workflows first.", 409);
  if (!profile) throw new ImportedLeadError("Approve the Organization Intelligence profile first.", 409);
  const [settings, choices] = await Promise.all([getByokSettings(), agentModelChoices()]);
  const preferred = config.primary ?? settings.defaultModel;
  if (!preferred) throw new ImportedLeadError("Connect OpenRouter and select a model in Settings → AI models.", 409);
  const managedAlternatives = !config.primary && preferred.provider === OPENROUTER_MANAGED_PROVIDER
    ? (settings.modelsByProvider[preferred.provider] ?? []).map((modelId) => ({ provider: preferred.provider, modelId }))
    : [];
  const routes = [preferred, config.fallback, config.alternative, ...managedAlternatives].flatMap((selection) => {
    if (!selection) return [];
    const model = choices.find((choice) => selectionKey({ provider: choice.provider, modelId: choice.id }) === selectionKey(selection));
    return model ? [{ selection, model }] : [];
  }).filter(({ selection }, index, list) => list.findIndex((route) => selectionKey(route.selection) === selectionKey(selection)) === index);
  if (!routes.length) throw new ImportedLeadError("Select an enabled model that supports tools in Settings → AI models.", 409);
  const name = profile.profile.company.name || organizationName;
  const profileContext = JSON.stringify(profile.profile).slice(0, 20_000);

  /** What a run used, for provenance on what it produced (ADR-005). `model` is the route that answered. */
  type RunInfo = { executionId: string; agentPromptVersion: number; profileVersion: number; model: string };
  return async function execute<T>(
    work: (infer: <Result>(task: ({ schema: z.ZodType<Result> } | { contract: OutputContract<Result> }) & {
      tool: string; instructions: string; input: unknown; validate?: (output: Result) => void;
    }) => Promise<Result>, info: RunInfo) => Promise<T>,
  ) {
    const id = randomUUID();
    const info: RunInfo = { executionId: id, agentPromptVersion: prompt.version, profileVersion: profile.version, model: routes[0].selection.modelId };
    let modelId = routes[0].selection.modelId;
    await startPromptRun({ id, agent, purpose: "operational", promptVersion: prompt.version, profileVersion: profile.version, model: modelId });
    try {
      const output = await withApiUsage({
        executionId: id, agent, leadId, promptVersion: prompt.version, profileVersion: profile.version,
      }, () => work(async (task) => {
        const { tool, instructions, input, validate } = task;
        const contract: OutputContract<unknown> = "contract" in task ? task.contract : zodContract(task.schema);
        // Protected sections (tools, output format, examples) are stripped: the
        // sandbox's tool names and example shapes differ from the live tools.
        const request = buildAgentRequest({ prompt, organizationName: name, now: new Date(), input, approvedOrganization: profileContext });
        const rules = (await getPrompt("agents/execution-rules", {
          task: instructions, editable_instructions: request.editableInstructions,
        })).text;
        const promptTokens = estimateTokens(rules, request.userPrompt, JSON.stringify(contract.jsonSchema));
        let skippedForBudget = 0;
        for (const { selection, model } of routes) {
          if (!routeBudget({ contextLength: model.context_length, maxOutputTokens: agentOutputTokens(agent, config.maxOutputTokens), promptTokens }).fits) {
            skippedForBudget++;
            console.warn(`[agent ${agent}] skipped ${selection.modelId}: ~${promptTokens} prompt tokens exceed its context budget`);
            continue;
          }
          modelId = selection.modelId;
          info.model = modelId;
          const runtime = await getOpenRouterRuntime(selection, agentRequestTimeoutMs(agent)).catch(() => null);
          if (!runtime) continue;
          try {
            const result = await withApiUsage({ catalogPricing: model.pricing }, () => completeStructuredWithOpenRouter({
              requestedModel: selection, timeoutMs: agentRequestTimeoutMs(agent), maxAttempts: 3, maxRetryOutputTokens: 16_384,
              maxOutputTokens: agentOutputTokens(agent, config.maxOutputTokens),
              temperature: model.supportedParameters?.includes("temperature") ? config.temperature ?? undefined : undefined,
              reasoningEffort: model.supportedParameters?.includes("reasoning") && config.reasoning !== "default" ? config.reasoning : undefined,
              signal, schemaName: tool, jsonSchema: contract.jsonSchema,
              systemPrompt: rules,
              userPrompt: request.userPrompt,
              accept: (raw) => {
                const decoded = contract.parse(JSON.parse(raw));
                validate?.(decoded as never);
              },
            }, { runtime: async () => runtime }));
            return contract.parse(JSON.parse(result.text)) as never;
          } catch (error) {
            if (signal.aborted) throw error;
            if (error instanceof ApiBudgetExceeded) throw new ImportedLeadError("The workspace AI budget is paused or exhausted. Check API Usage.", 409, "budget_limit");
            const status = typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
            const providerError = error instanceof StructuredProviderResponseError ? error : error instanceof Error
              && error.cause instanceof StructuredProviderResponseError ? error.cause : null;
            const providerStatus = providerError?.status ?? status;
            if (providerStatus === 404 || (providerError && (providerStatus === undefined || Number(providerStatus) >= 500))) continue;
            if (providerStatus === 401 || providerStatus === 403) throw new ImportedLeadError("OpenRouter rejected the request. Check the API key and model permissions in AI Settings.", 409);
            if (providerStatus === 402) throw new ImportedLeadError("OpenRouter reported insufficient credits.", 409);
            if (error instanceof Error && error.message.includes("ran out of output tokens")) {
              throw new ImportedLeadError(`The model ${modelId} ran out of output tokens. Raise the limit in Settings → AI models and try again.`);
            }
            // The person sees a generic message; keep the real reason in the server log.
            console.error(`[agent ${agent}] ${modelId} gave no valid result:`, error instanceof Error ? `${error.message}${error.cause instanceof Error ? ` (cause: ${error.cause.message})` : ""}` : String(error));
            throw new ImportedLeadError(`The model ${modelId} could not produce a valid ${agent === "followUp" ? "follow-up" : agent} result. Check the published prompt and model settings, then retry.`);
          }
        }
        if (skippedForBudget === routes.length) {
          const exceeded = new PromptBudgetExceeded(`The ${agent} request (~${promptTokens.toLocaleString("en-US")} tokens) does not fit any configured model's context window. Shorten the prompt or choose a model with a larger context in Settings → AI models.`);
          throw new ImportedLeadError(exceeded.message, 422, exceeded.code);
        }
        throw new ImportedLeadError("OpenRouter could not route this request to an enabled model. Choose an available model that supports tools in Settings → AI models.", 409);
      }, info));
      await finishPromptRun(id, "succeeded", modelId);
      return output;
    } catch (error) {
      await finishPromptRun(id, "failed", modelId);
      throw error;
    }
  };
}

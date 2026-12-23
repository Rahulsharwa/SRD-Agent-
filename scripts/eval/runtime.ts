/**
 * The app's OpenRouter completion runtime for evaluations: the eval's own
 * key, and the run's budget checked before every call (retries included)
 * and charged with the cost OpenRouter reports.
 */
import { OPENROUTER_MANAGED_PROVIDER, openRouterTextRouting } from "@/lib/ai/openrouter-types";
import { createOpenRouterClient } from "@/lib/ai/server/openrouter";
import type { StructuredCompletionRuntime } from "@/lib/ai/server/structuredCompletion";
import { EvalBudgetReached, type EvalBudget } from "./budget";

export function evalRuntime(key: string, model: string, budget: EvalBudget): StructuredCompletionRuntime {
  return async (requested, timeoutMs) => {
    const client = createOpenRouterClient(key, timeoutMs);
    return {
      client: { chat: { completions: { create: async (request: never, options: { signal?: AbortSignal }) => {
        budget.beforeCall();
        const response = await client.chat.completions.create(request, options) as unknown as { usage?: { cost?: number } };
        budget.record(response.usage?.cost);
        return response as never;
      } } } },
      selection: requested ?? { provider: OPENROUTER_MANAGED_PROVIDER, modelId: model },
      provider: openRouterTextRouting(OPENROUTER_MANAGED_PROVIDER),
    };
  };
}

/** The budget's message when it stopped the call (directly or as the cause), else null. */
export function budgetStop(error: unknown) {
  if (error instanceof EvalBudgetReached) return error.message;
  if (error instanceof Error && error.cause instanceof EvalBudgetReached) return error.cause.message;
  return null;
}

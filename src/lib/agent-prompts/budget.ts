/**
 * Runtime token budgets per model (pure, client-safe).
 *
 * No tokenizer is bundled: a conservative 3.5 characters per token
 * over-estimates English prose and JSON slightly, which is the safe side.
 * A request fits a model when its estimated prompt plus the reserved output
 * stays inside the context window less a 10 % margin.
 */
export const CHARS_PER_TOKEN = 3.5;
export const CONTEXT_MARGIN = 0.1;
/** Used when the catalog does not state a model's context window. */
export const UNKNOWN_CONTEXT_TOKENS = 32_768;
/** What a run adds beyond the prompt text at publish time (record, profile, rules). */
export const RUN_INPUT_ALLOWANCE_TOKENS = 8_000;

export function estimateTokens(...texts: string[]) {
  return Math.ceil(texts.reduce((total, text) => total + text.length, 0) / CHARS_PER_TOKEN);
}

export type RouteBudget = {
  contextTokens: number;
  contextKnown: boolean;
  promptTokens: number;
  outputTokens: number;
  availableTokens: number;
  fits: boolean;
};

export function routeBudget(input: { contextLength?: number | null; maxOutputTokens: number; promptTokens: number }): RouteBudget {
  const contextKnown = typeof input.contextLength === "number" && input.contextLength > 0;
  const contextTokens = contextKnown ? input.contextLength! : UNKNOWN_CONTEXT_TOKENS;
  const availableTokens = Math.floor(contextTokens * (1 - CONTEXT_MARGIN)) - input.maxOutputTokens;
  return {
    contextTokens, contextKnown, promptTokens: input.promptTokens, outputTokens: input.maxOutputTokens,
    availableTokens, fits: input.promptTokens <= availableTokens,
  };
}

export class PromptBudgetExceeded extends Error {
  readonly code = "prompt_budget_exceeded";
}

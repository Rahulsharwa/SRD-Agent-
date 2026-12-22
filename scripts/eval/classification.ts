/**
 * Reply classification evaluation: runs the labelled replies in
 * classification-cases.ts through the app's own classifier (classifyCrmReply,
 * the prompts in code, the default taxonomy) on a dedicated OpenRouter key,
 * and fails when accuracy falls below the threshold.
 *
 *   EVAL_OPENROUTER_API_KEY=… bun run --conditions=react-server scripts/eval/classification.ts
 *
 * Environment:
 *   EVAL_OPENROUTER_API_KEY  its own key, with its own credit limit set at OpenRouter (required)
 *   EVAL_MODEL               OpenRouter model id (default openai/gpt-4.1-mini)
 *   EVAL_MAX_CALLS           hard limit on model calls, retries included (default 60)
 *   EVAL_MAX_USD             hard limit on reported cost (default 0.50)
 *   EVAL_MIN_ACCURACY        0–1 (default 0.85)
 *
 * Needs no database and no organization: prompts come from the copies in
 * code, nothing is traced, nothing is written but the result file
 * (eval-results/, and the GitHub step summary when there is one).
 *
 * Exit: 0 passed, 1 below the threshold, 2 the budget stopped the run,
 * 3 misconfigured.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { OPENROUTER_MANAGED_PROVIDER, openRouterTextRouting } from "@/lib/ai/openrouter-types";
import { createOpenRouterClient } from "@/lib/ai/server/openrouter";
import { completeStructuredWithOpenRouter, type StructuredCompletionRuntime } from "@/lib/ai/server/structuredCompletion";
import { classifyCrmReply } from "@/lib/crm/ai/classify";
import type { ClassificationCategory, ClassificationSubcategory, ClassifyCrmReplyInput } from "@/lib/crm/ai/types";
import { slugifySubcategoryKey } from "@/lib/crm/categories";
import { DEFAULT_SUBCATEGORIES } from "@/lib/crm/defaults";
import { getPrompt } from "@/lib/observability/langfuse";
import { EvalBudget, EvalBudgetReached, limitFromEnv } from "./budget";
import { CLASSIFICATION_CASES, OUR_EMAIL, type ClassificationCase } from "./classification-cases";

const key = process.env.EVAL_OPENROUTER_API_KEY?.trim();
if (!key) {
  console.error("Set EVAL_OPENROUTER_API_KEY: a key used only for evaluations, with its own credit limit.");
  process.exit(3);
}
const model = process.env.EVAL_MODEL?.trim() || "openai/gpt-4.1-mini";
const minAccuracy = Math.min(1, limitFromEnv(process.env.EVAL_MIN_ACCURACY, 0.85));
const budget = new EvalBudget(Math.floor(limitFromEnv(process.env.EVAL_MAX_CALLS, 60)), limitFromEnv(process.env.EVAL_MAX_USD, 0.5));

const categories: ClassificationCategory[] = [
  { key: "interested", label: "Interested" },
  { key: "not_interested", label: "Not Interested" },
  { key: "customer", label: "Customer" },
  { key: "other", label: "Other" },
];
const subcategories: ClassificationSubcategory[] = DEFAULT_SUBCATEGORIES.map((entry) => ({
  id: randomUUID(), categoryKey: entry.categoryKey, key: slugifySubcategoryKey(entry.name), name: entry.name,
  description: entry.description, classificationGuidance: entry.classificationGuidance,
  reviewRequired: false, stageRank: entry.stageRank,
}));

// The app's completion path, with the eval key and the budget in front of every call (retries included).
const runtime: StructuredCompletionRuntime = async (requested, timeoutMs) => {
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

function input(testCase: ClassificationCase): ClassifyCrmReplyInput {
  const sent = new Date(Date.UTC(2026, 11, 1, 9));
  const outbound = { id: randomUUID(), channel: "email" as const, direction: "outbound" as const, sentAt: sent, subject: OUR_EMAIL.subject, bodyText: OUR_EMAIL.body };
  const inbound = { id: randomUUID(), channel: "email" as const, direction: "inbound" as const, sentAt: new Date(sent.getTime() + 86_400_000),
    subject: `Re: ${OUR_EMAIL.subject}`, bodyText: testCase.reply };
  return {
    categories, subcategories,
    person: { fullName: "Priya Raman", firstName: "Priya", email: "priya@northwind.example", title: "Head of Finance" },
    company: { name: "Northwind", domain: "northwind.example" },
    currentClassification: { categoryKey: null, subcategoryKey: null, categoryLocked: false },
    latestInboundMessage: inbound, recentConversation: [outbound, inbound],
    policy: { autoApplyConfidence: 0.8, reviewOther: false, customerRequiresReview: true },
    requestedModel: { provider: OPENROUTER_MANAGED_PROVIDER, modelId: model },
  };
}

type Outcome = { id: string; expected: string; got: string | null; correct: boolean; confidence?: number; error?: string };

async function main() {
  const outcomes: Outcome[] = [];
  let stoppedBy: string | null = null;
  for (const testCase of CLASSIFICATION_CASES) {
    const expected = testCase.subcategory ? `${testCase.category}/${testCase.subcategory}` : testCase.category;
    try {
      const result = await classifyCrmReply(input(testCase), {
        // As completeClassificationWithOpenRouter does, with the eval runtime.
        complete: async (request) => completeStructuredWithOpenRouter({
          ...request, schemaName: "crm_reply_classification", schemaDescription: (await getPrompt("crm/classify-tool")).text,
        }, { runtime }),
      });
      const got = result.subcategoryKey ? `${result.categoryKey}/${result.subcategoryKey}` : result.categoryKey;
      const correct = result.categoryKey === testCase.category && (!testCase.subcategory || result.subcategoryKey === testCase.subcategory);
      outcomes.push({ id: testCase.id, expected, got, correct, confidence: result.confidence });
    } catch (error) {
      if (error instanceof EvalBudgetReached || error instanceof Error && error.cause instanceof EvalBudgetReached) {
        stoppedBy = error instanceof EvalBudgetReached ? error.message : (error.cause as Error).message;
        break;
      }
      outcomes.push({ id: testCase.id, expected, got: null, correct: false, error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    }
  }

  const correct = outcomes.filter((o) => o.correct).length;
  const accuracy = correct / CLASSIFICATION_CASES.length;
  const passed = !stoppedBy && accuracy >= minAccuracy;
  const report = {
    eval: "crm-reply-classification", model, finishedAt: new Date().toISOString(),
    cases: CLASSIFICATION_CASES.length, run: outcomes.length, correct, accuracy, minAccuracy, passed, stoppedBy,
    spend: { calls: budget.calls, usd: Number(budget.usd.toFixed(6)), unpricedCalls: budget.unpriced, maxCalls: budget.maxCalls, maxUsd: budget.maxUsd },
    outcomes,
  };
  mkdirSync("eval-results", { recursive: true });
  writeFileSync(`eval-results/classification-${report.finishedAt.slice(0, 10)}.json`, `${JSON.stringify(report, null, 2)}\n`);

  const lines = [
    `### Reply classification: ${passed ? "passed" : "FAILED"}`,
    "",
    `${correct} of ${CLASSIFICATION_CASES.length} correct (${(accuracy * 100).toFixed(0)}%, needs ${(minAccuracy * 100).toFixed(0)}%) on \`${model}\`;`
      + ` ${budget.calls} calls, $${budget.usd.toFixed(4)}${budget.unpriced ? ` (+${budget.unpriced} unpriced)` : ""}.`,
    ...(stoppedBy ? ["", `**Stopped by the budget:** ${stoppedBy}.`] : []),
    "",
    "| Case | Expected | Got | |",
    "| --- | --- | --- | --- |",
    ...outcomes.map((o) => `| ${o.id} | ${o.expected} | ${o.got ?? `error: ${o.error}`} | ${o.correct ? "ok" : "**wrong**"} |`),
  ];
  console.log(lines.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
  process.exit(stoppedBy ? 2 : passed ? 0 : 1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(3);
});

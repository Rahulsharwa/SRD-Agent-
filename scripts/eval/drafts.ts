/**
 * V2 email writer evaluation: the First-touch writer (Agent 02) on the
 * package's Corporate, Event and Occasion records and the Follow-up writer
 * (Agent 03) on its record, each run EVAL_DRAFT_REPEATS times, on a dedicated
 * OpenRouter key. A run passes when the model returns a draft that passes
 * exactly what a live draft must: the package schema and validateV2Output,
 * which includes the V3 format checks (firstTouchFormatIssues /
 * followUpFormatIssues). As live, a result that fails is sent back to be
 * fixed, up to three attempts; the report also counts first-try passes.
 *
 *   EVAL_OPENROUTER_API_KEY=… bun run --conditions=react-server scripts/eval/drafts.ts
 *
 * Environment:
 *   EVAL_OPENROUTER_API_KEY  its own key, with its own credit limit set at OpenRouter (required)
 *   EVAL_MODEL               OpenRouter model id (default openai/gpt-4.1-mini)
 *   EVAL_MAX_CALLS           hard limit on model calls, retries included (default 30)
 *   EVAL_MAX_USD             hard limit on reported cost (default 0.50)
 *   EVAL_DRAFT_REPEATS       runs per record (default 2)
 *   EVAL_MIN_DRAFT_PASS      0–1, share of runs that must pass (default 0.75)
 *
 * The prompts are the ones a new organization starts with: the package text
 * (v2PackagePrompt) inside the execution rules and the V2 task line, built by
 * the same buildAgentRequest as live runs and the publish gate's fixture
 * test. Needs no database and no organization; nothing is traced, nothing is
 * written but the result file (eval-results/, and the GitHub step summary).
 *
 * Exit: 0 passed, 1 below the threshold, 2 the budget stopped the run,
 * 3 misconfigured.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { OPENROUTER_MANAGED_PROVIDER } from "@/lib/ai/openrouter-types";
import { completeStructuredWithOpenRouter } from "@/lib/ai/server/structuredCompletion";
import { DEFAULT_AGENT_MODEL_CONFIG } from "@/lib/agent-models/config";
import { agentOutputTokens, agentRequestTimeoutMs, submissionTool } from "@/lib/agent-prompts/config";
import { agentOutputContract } from "@/lib/agent-prompts/outputContract";
import { buildAgentRequest } from "@/lib/agent-prompts/request";
import { v2PackagePrompt } from "@/lib/agent-prompts/v2/agents";
import { V2_FIXTURES } from "@/lib/agent-prompts/v2/fixtures";
import { getPrompt } from "@/lib/observability/langfuse";
import { v2TaskPrompt } from "@/lib/outreach/v2/taskPrompt.server";
import type { V2Output, V2Record } from "@/lib/outreach/v2/types";
import { validateV2Output } from "@/lib/outreach/v2/validate";
import { EvalBudget, limitFromEnv } from "./budget";
import { budgetStop, evalRuntime } from "./runtime";

const key = process.env.EVAL_OPENROUTER_API_KEY?.trim();
if (!key) {
  console.error("Set EVAL_OPENROUTER_API_KEY: a key used only for evaluations, with its own credit limit.");
  process.exit(3);
}
const model = process.env.EVAL_MODEL?.trim() || "openai/gpt-4.1-mini";
const repeats = Math.floor(limitFromEnv(process.env.EVAL_DRAFT_REPEATS, 2));
const minPass = Math.min(1, limitFromEnv(process.env.EVAL_MIN_DRAFT_PASS, 0.75));
const budget = new EvalBudget(Math.floor(limitFromEnv(process.env.EVAL_MAX_CALLS, 30)), limitFromEnv(process.env.EVAL_MAX_USD, 0.5));
const runtime = evalRuntime(key, model, budget);

const AGENTS = [
  { agent: "v2FirstTouch", action: "draft_initial", label: "First-touch writer" },
  { agent: "v2FollowUp", action: "draft_followup", label: "Follow-up writer" },
] as const;

type Outcome = { agent: string; record: string; run: number; passed: boolean; firstTry: boolean; attempts: number; action?: string; errors: string[] };

/** One writer run on one record, as the publish gate's fixture test sends it. */
async function writeOnce(agent: (typeof AGENTS)[number], fixture: { key: string; record: Record<string, unknown> }, run: number): Promise<Outcome> {
  const context = (fixture.record as { context?: object }).context ?? {};
  const record = { ...fixture.record, context: { ...context, mode: "preview" } } as unknown as V2Record;
  const organizationName = record.company_knowledge.brand_name || "Example organization";
  const now = new Date(record.context.now ?? Date.now());
  const prompt = v2PackagePrompt(agent.agent, organizationName);
  const built = buildAgentRequest({ prompt, organizationName, now, input: record });
  const system = (await getPrompt("agents/execution-rules", {
    task: (await v2TaskPrompt(agent.agent, record)).text, editable_instructions: built.editableInstructions,
  })).text;
  const contract = agentOutputContract(agent.agent);
  let attempts = 0;
  let lastErrors: string[] = [];
  const outcome: Outcome = { agent: agent.label, record: fixture.key, run, passed: false, firstTry: false, attempts: 0, errors: [] };
  try {
    const result = await completeStructuredWithOpenRouter({
      requestedModel: { provider: OPENROUTER_MANAGED_PROVIDER, modelId: model },
      timeoutMs: agentRequestTimeoutMs(agent.agent), maxAttempts: 3, maxRetryOutputTokens: 16_384,
      maxOutputTokens: agentOutputTokens(agent.agent, DEFAULT_AGENT_MODEL_CONFIG.maxOutputTokens),
      schemaName: submissionTool(agent.agent), schemaDescription: "Return the validated preview for review.",
      jsonSchema: contract.jsonSchema, systemPrompt: system, userPrompt: built.userPrompt,
      accept: (text) => {
        attempts += 1;
        const output = contract.parse(JSON.parse(text)) as V2Output;
        const errors = output.action === agent.action ? validateV2Output(agent.agent, output, record).errors : [`expected ${agent.action}, got ${output.action}`];
        lastErrors = errors;
        if (errors.length) throw new Error(`Fix these and return the whole object again: ${errors.join(" ")}`);
      },
    }, { runtime });
    const output = JSON.parse(result.text) as V2Output;
    return { ...outcome, passed: true, firstTry: attempts === 1, attempts, action: output.action };
  } catch (error) {
    const stop = budgetStop(error);
    if (stop) throw error;
    return { ...outcome, attempts, errors: lastErrors.length ? lastErrors : [error instanceof Error ? error.message.slice(0, 300) : String(error)] };
  }
}

async function main() {
  const outcomes: Outcome[] = [];
  let stoppedBy: string | null = null;
  const planned = AGENTS.reduce((sum, { agent }) => sum + V2_FIXTURES[agent].length * repeats, 0);
  outer: for (const agent of AGENTS) {
    for (const fixture of V2_FIXTURES[agent.agent]) {
      for (let run = 1; run <= repeats; run++) {
        try {
          outcomes.push(await writeOnce(agent, fixture, run));
        } catch (error) {
          stoppedBy = budgetStop(error);
          if (!stoppedBy) throw error;
          break outer;
        }
      }
    }
  }

  const passed = outcomes.filter((o) => o.passed).length;
  const firstTry = outcomes.filter((o) => o.firstTry).length;
  const passRate = passed / planned;
  const ok = !stoppedBy && passRate >= minPass;
  const report = {
    eval: "v2-email-writers", model, finishedAt: new Date().toISOString(), repeats,
    planned, run: outcomes.length, passed, firstTry, passRate, minPass, ok, stoppedBy,
    spend: { calls: budget.calls, usd: Number(budget.usd.toFixed(6)), unpricedCalls: budget.unpriced, maxCalls: budget.maxCalls, maxUsd: budget.maxUsd },
    outcomes,
  };
  mkdirSync("eval-results", { recursive: true });
  writeFileSync(`eval-results/drafts-${report.finishedAt.slice(0, 10)}.json`, `${JSON.stringify(report, null, 2)}\n`);

  const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 160);
  const lines = [
    `### V2 email writers: ${ok ? "passed" : "FAILED"}`,
    "",
    `${passed} of ${planned} drafts passed the live checks (${(passRate * 100).toFixed(0)}%, needs ${(minPass * 100).toFixed(0)}%), ${firstTry} on the first try, on \`${model}\`;`
      + ` ${budget.calls} calls, $${budget.usd.toFixed(4)}${budget.unpriced ? ` (+${budget.unpriced} unpriced)` : ""}.`,
    ...(stoppedBy ? ["", `**Stopped:** ${stoppedBy}.`] : []),
    "",
    "| Writer | Record | Run | Attempts | |",
    "| --- | --- | --- | --- | --- |",
    ...outcomes.map((o) => `| ${o.agent} | ${o.record} | ${o.run} | ${o.attempts} | ${o.passed ? "ok" : `**failed:** ${cell(o.errors.join(" "))}`} |`),
  ];
  console.log(lines.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
  process.exit(stoppedBy ? 2 : ok ? 0 : 1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(3);
});

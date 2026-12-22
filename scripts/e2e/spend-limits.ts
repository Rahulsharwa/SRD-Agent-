/**
 * Proves the spending limits (src/lib/api-usage/budgets.ts, track.ts) on a
 * throwaway database it creates beside DATABASE_URL:
 *
 *   1. an organization's provider budget at its limit refuses a paid call
 *      (SignalHire) before it is made, and records it as "blocked";
 *   2. another organization, and a provider the budget does not cover, are
 *      not affected; a budget measured in a provider's credits refuses at
 *      its credit limit;
 *   3. a "pause AI" budget refuses model calls and no paid call;
 *   4. PLATFORM_MONTHLY_AI_CAP_USD refuses model calls in every organization
 *      once spend across all of them reaches it;
 *   5. a CRM job refused by a budget waits 15 minutes without spending an
 *      attempt, where a real failure spends one;
 *   6. monitoring reports the reached budget and cap as critical and emails
 *      the operator once each.
 *
 * No provider is called (every "call" is a stub) and no email leaves this
 * machine (the platform mailer has no key here and logs instead).
 *
 *   bun run --conditions=react-server scripts/e2e/spend-limits.ts
 *
 * Refuses a non-local DATABASE_URL; drops its database at the end.
 */
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import postgres from "postgres";

const base = process.env.DATABASE_URL ?? "";
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(base)) {
  console.error("Refusing to run: DATABASE_URL must point at a local database server.");
  process.exit(1);
}
const name = `agentsdr_e2e_spend_${process.pid}`;
const url = new URL(base);
const adminUrl = new URL(base);
adminUrl.pathname = "/postgres";
url.pathname = `/${name}`;
const ssl = process.env.DATABASE_SSL === "disable" ? false : "prefer";

let passed = 0;
function check(condition: unknown, what: string): asserts condition {
  if (!condition) throw new Error(`FAILED: ${what}`);
  passed++;
  console.log(`  ok  ${what}`);
}

async function main() {
  const admin = postgres(adminUrl.toString(), { ssl, max: 1, onnotice: () => {} });
  await admin.unsafe(`create database ${name}`);
  await admin.end();
  try {
    const env = { ...process.env, DATABASE_URL: url.toString() };
    for (const script of ["scripts/db/setup.ts", "scripts/db/migrate.ts"]) {
      const run = spawnSync(process.execPath, [script], { env, encoding: "utf8" });
      if (run.status !== 0) throw new Error(`${script} failed: ${run.stderr || run.stdout}`);
    }
    process.env.DATABASE_URL = url.toString();
    delete process.env.EMAILIT_API_KEY;
    delete process.env.RESEND_API_KEY;
    delete process.env.PLATFORM_MONTHLY_AI_CAP_USD;
    await run();
  } finally {
    const drop = postgres(adminUrl.toString(), { ssl, max: 1, onnotice: () => {} });
    await drop.unsafe(`drop database if exists ${name} with (force)`);
    await drop.end();
  }
}

async function run() {
  const { db } = await import("@/lib/db");
  const { sql } = await import("drizzle-orm");
  const { runInOrganization } = await import("@/lib/tenancy/scope");
  const { ApiBudgetExceeded, saveBudgetRules } = await import("@/lib/api-usage/budgets");
  const { trackApiRequest } = await import("@/lib/api-usage/track");
  const { enqueueCrmJob } = await import("@/lib/crm/queue");
  const { drainOnce, registerCrmJobHandler } = await import("@/lib/crm/worker");
  const { runMonitoringChecks } = await import("@/lib/monitoring/checks.server");

  const orgA = randomUUID();
  const orgB = randomUUID();
  await db.execute(sql`insert into organizations (id, name, slug) values
    (${orgA}::uuid, 'Budgeted', ${`spend-a-${orgA.slice(0, 8)}`}), (${orgB}::uuid, 'Unbudgeted', ${`spend-b-${orgB.slice(0, 8)}`})`);
  // This month's spend: A has used $1 of SignalHire, B $2.50 of models.
  await db.execute(sql`insert into api_usage_events (organization_id, provider, action, status, latency_ms, actual_cost, currency, occurred_at) values
    (${orgA}::uuid, 'signalhire', 'enrich', 'success', 0, 1, 'USD', now()),
    (${orgB}::uuid, 'openrouter', 'chat/completions', 'success', 0, 2.5, 'USD', now())`);

  let calls = 0;
  const stub = async () => { calls++; return new Response("{}", { status: 200 }); };
  const attempt = async (org: string, provider: string, kind: "paid" | "inference") => {
    const before = calls;
    try {
      await runInOrganization(org, () => trackApiRequest(provider, "e2e", stub, undefined, kind === "paid" ? { paid: true } : { inference: true }));
      return calls > before ? "called" : "not called";
    } catch (error) {
      return error instanceof ApiBudgetExceeded && calls === before ? "refused" : `error: ${String(error)}`;
    }
  };
  const blocked = async (org: string, provider: string) => Number((await db.execute<{ n: number }>(sql`
    select count(*)::int as n from api_usage_events where organization_id = ${org}::uuid and provider = ${provider}
    and status = 'blocked' and error_code = 'budget_limit'`))[0]?.n ?? 0);

  console.log("\n1-2. A provider budget at its limit");
  await runInOrganization(orgA, () => saveBudgetRules([{ period: "monthly", scope: "provider", target: "signalhire", limit: 1, action: "pause_scope" }]));
  check(await attempt(orgA, "signalhire", "paid") === "refused", "A's SignalHire call is refused before it is made");
  check(await blocked(orgA, "signalhire") === 1, "the refusal is recorded as blocked / budget_limit");
  check(await attempt(orgA, "apify", "paid") === "called", "A's Apify call, not covered by that budget, goes through");
  check(await attempt(orgB, "signalhire", "paid") === "called", "B, with no budget, is not affected");

  console.log("\n2b. A credit budget (SignalHire bills in credits, not dollars)");
  await db.execute(sql`insert into api_usage_events (organization_id, provider, action, status, latency_ms, credits, occurred_at)
    values (${orgB}::uuid, 'signalhire', 'enrich', 'success', 0, 5, now())`);
  await runInOrganization(orgB, () => saveBudgetRules([{ period: "monthly", scope: "provider", target: "signalhire", limit: 10, action: "pause_scope", unit: "credits" }]));
  check(await attempt(orgB, "signalhire", "paid") === "called", "B under its 10-credit SignalHire limit (5 used): the call goes through");
  await db.execute(sql`insert into api_usage_events (organization_id, provider, action, status, latency_ms, credits, occurred_at)
    values (${orgB}::uuid, 'signalhire', 'enrich', 'success', 0, 5, now())`);
  check(await attempt(orgB, "signalhire", "paid") === "refused", "at 10 credits used, B's next SignalHire call is refused");
  await runInOrganization(orgB, () => saveBudgetRules([]));

  console.log("\n3. A pause-AI budget");
  await runInOrganization(orgA, () => saveBudgetRules([{ period: "monthly", scope: "all", target: "", limit: 0.5, action: "pause_ai" }]));
  check(await attempt(orgA, "openrouter", "inference") === "refused", "A's model call is refused");
  check(await attempt(orgA, "signalhire", "paid") === "called", "A's paid non-AI call is not");

  console.log("\n4. The platform-wide cap");
  check(await attempt(orgB, "openrouter", "inference") === "called", "without PLATFORM_MONTHLY_AI_CAP_USD, B's model call goes through");
  process.env.PLATFORM_MONTHLY_AI_CAP_USD = "2";
  check(await attempt(orgB, "openrouter", "inference") === "refused", "with a $2 cap and $2.50 spent this month, B's model call is refused");
  check(await attempt(orgB, "signalhire", "paid") === "called", "the cap does not touch paid non-AI calls");

  console.log("\n5. A budget-paused CRM job waits without spending an attempt");
  let failWith: Error = new ApiBudgetExceeded("AI execution is paused by an API usage budget.");
  const unregister = registerCrmJobHandler("classification", async () => { throw failWith; });
  // The job's message need not exist for this: the handler is a stub. This database is thrown away.
  await db.execute(sql`alter table crm_jobs disable trigger crm_jobs_validate_entity_trg`);
  const { job } = await runInOrganization(orgA, () => enqueueCrmJob({ kind: "classification", entityId: randomUUID() }));
  const state = async () => (await db.execute<{ status: string; attempts: number; minutes: number; lastError: string | null }>(sql`
    select status, attempts, extract(epoch from run_after - now()) / 60 as minutes, last_error as "lastError" from crm_jobs where id = ${job.id}::uuid`))[0]!;
  await drainOnce();
  let after = await state();
  check(after.status === "queued" && after.attempts === 0, `queued again with no attempt spent (status ${after.status}, attempts ${after.attempts})`);
  check(Number(after.minutes) > 14 && Number(after.minutes) <= 15, `tried again in about 15 minutes (${Math.round(Number(after.minutes))})`);
  check(after.lastError?.includes("budget"), "its last error says why");
  failWith = new Error("model returned HTTP 500");
  await db.execute(sql`update crm_jobs set run_after = now() where id = ${job.id}::uuid`);
  await drainOnce();
  after = await state();
  check(after.status === "queued" && after.attempts === 1, `a real failure spends an attempt (attempts ${after.attempts})`);
  unregister();

  console.log("\n6. Monitoring and the operator's email");
  await runInOrganization(orgA, () => saveBudgetRules([{ period: "monthly", scope: "provider", target: "signalhire", limit: 1, action: "pause_scope" }]));
  process.env.ALERT_EMAIL_TO = "ops@alerts.test";
  const sent: string[] = [];
  const log = console.log;
  const errorLog = console.error;
  console.log = (...args: unknown[]) => { const line = args.join(" "); if (line.startsWith("[auth/email]")) sent.push(line); };
  console.error = () => {};
  try { await runMonitoringChecks(); } finally { console.log = log; console.error = errorLog; }
  const rows = await db.execute<{ key: string; org: string | null; status: string; message: string }>(sql`
    select check_key as key, organization_id::text as org, status, message from monitoring_checks where check_key like 'spend.%'`);
  const budget = rows.find((r) => r.key === "spend.budget" && r.org === orgA);
  check(budget?.status === "critical" && budget.message.includes("signalhire"), `A's budget check is critical: ${budget?.message}`);
  check(!rows.some((r) => r.key === "spend.budget" && r.org === orgB), "B, with no budget, has no budget check");
  const cap = rows.find((r) => r.key === "spend.platform_cap");
  check(cap?.status === "critical", `the platform cap check is critical: ${cap?.message}`);
  const toOps = sent.filter((l) => l.includes("ops@alerts.test"));
  check(toOps.length === 2 && toOps.some((l) => l.includes("API usage budgets")) && toOps.some((l) => l.includes("Platform AI spending cap")),
    `one alert email per check (${toOps.length})`);

  console.log(`\n${passed} checks passed.`);
}

main().then(() => process.exit(0), (error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

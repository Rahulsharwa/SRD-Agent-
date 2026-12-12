/**
 * Runs every e2e script that proves a scenario of docs/baserow-cloud/plan.md
 * §12 (the matrix: docs/baserow-cloud/scenarios.md), one after another, on a
 * local disposable database, and prints one line per script.
 *
 *   DATABASE_URL=postgres://…@127.0.0.1:5432/<disposable> bun run --conditions=react-server scripts/e2e/run-scenarios.ts [--skip-load]
 *
 * Each script makes its own organizations and removes them. The tenancy
 * isolation test needs a running server, so it is not run here: see
 * CLAUDE.md ("Prove isolation after changing data access").
 */
import { spawnSync } from "node:child_process";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}

const SCRIPTS: { file: string; scenarios: string }[] = [
  { file: "send-safety.ts", scenarios: "3, 4, 25, 29" },
  { file: "suppression-scopes.ts", scenarios: "10, 11" },
  { file: "campaign-revisions.ts", scenarios: "10, 23" },
  { file: "baserow-connections.ts", scenarios: "9, 16" },
  { file: "baserow-structure.ts", scenarios: "6, 7" },
  { file: "baserow-sync.ts", scenarios: "4, 9, 20, 27" },
  { file: "baserow-limits.ts", scenarios: "1, 2, 26" },
  { file: "baserow-schema-migrations.ts", scenarios: "6, 15" },
  { file: "imports-lists.ts", scenarios: "11, 12, 28" },
  { file: "analytics.ts", scenarios: "5" },
  { file: "recovery-offboarding.ts", scenarios: "14, 19" },
  { file: "failure-scenarios.ts", scenarios: "8, 16, 18, 21, 22, 24, 26, 27, 30" },
  { file: "load-import.ts", scenarios: "12, 13, 28 (10,000 rows)" },
];

const skipLoad = process.argv.includes("--skip-load");
const results: { file: string; ok: boolean; checks: string; seconds: number }[] = [];
for (const { file, scenarios } of SCRIPTS) {
  if (skipLoad && file === "load-import.ts") continue;
  const started = performance.now();
  const run = spawnSync(process.execPath, ["run", "--conditions=react-server", `scripts/e2e/${file}`], { env: process.env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const seconds = (performance.now() - started) / 1000;
  const out = `${run.stdout}${run.stderr}`;
  const ok = run.status === 0;
  const checks = /(\d+) checks? passed/.exec(out)?.[1] ?? (out.match(/^\s*(✓|ok )/gm)?.length ?? 0).toString();
  results.push({ file, ok, checks, seconds });
  console.log(`${ok ? "✓" : "✗"} ${file.padEnd(30)} ${checks.padStart(3)} checks  ${seconds.toFixed(1).padStart(6)} s   §12 #${scenarios}`);
  if (!ok) console.log(out.split("\n").filter((line) => /✗|Error|assert/i.test(line)).slice(0, 12).map((line) => `    ${line}`).join("\n"));
}

const failed = results.filter((r) => !r.ok);
const total = results.reduce((n, r) => n + Number(r.checks), 0);
console.log(`\n${results.length - failed.length}/${results.length} scripts passed, ${total} checks.`);
process.exit(failed.length ? 1 : 0);

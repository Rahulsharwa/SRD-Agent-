/**
 * Phase 14 (docs/baserow-cloud/rollout.md): runs the Baserow Cloud plan's
 * database migrations, Phases 1–12, in the order they were written, and
 * stops at the first failure. Each migration is guarded (IF NOT EXISTS, one
 * transaction), so a re-run skips what is there.
 *
 *   bun run --conditions=react-server scripts/baserow-rollout.ts                  # what would run (read-only)
 *   bun run --conditions=react-server scripts/baserow-rollout.ts --apply          # run them
 *   bun run --conditions=react-server scripts/baserow-rollout.ts --rollback --apply  # undo, newest first (drops their tables and data)
 *
 * Any database other than localhost also needs `--confirm-host <host>`
 * matching DATABASE_URL's host, so a production run is never an accident.
 * Take a backup first (scripts/backup-database.ts).
 */
import { spawnSync } from "node:child_process";
import postgres from "postgres";

export const MIGRATIONS: { phase: number; script: string; marker: string; note?: string; args?: string[] }[] = [
  // Tables only: its registration runs today's code, which expects the later phases' columns (see FINAL).
  { phase: 1, script: "create-baserow-connection-tables.ts", marker: "baserow_connections", args: ["--ddl-only"], note: "tables now; registration at the end" },
  { phase: 2, script: "create-baserow-registry-tables.ts", marker: "baserow_tables" },
  { phase: 4, script: "create-identity-suppression-tables.ts", marker: "lead_identities", note: "backfills identities and suppression scopes" },
  { phase: 5, script: "create-campaign-revisions.ts", marker: "outreach_campaign_revisions", note: "backfills revision 1 from each campaign" },
  { phase: 6, script: "create-send-attempts.ts", marker: "outreach_send_attempts" },
  { phase: 7, script: "create-baserow-sync-tables.ts", marker: "baserow_sync_outbox", note: "adds version columns and their triggers; nothing is queued while sync is off" },
  { phase: 8, script: "create-baserow-limits-monitoring.ts", marker: "baserow_reconcile_cursors" },
  { phase: 9, script: "create-lead-lists-imports.ts", marker: "lead_lists" },
  { phase: 10, script: "create-analytics-tables.ts", marker: "campaign_daily_metrics", note: "backfills engagement from Emailit open/click times" },
  { phase: 11, script: "add-baserow-schema-conversions.ts", marker: "baserow_field_backups" },
  { phase: 12, script: "create-recovery-offboarding-tables.ts", marker: "recovery_holds" },
];

/** After every table exists: Phase 1's registration of each organization's existing Social and Imported Leads Baserow as connections. */
export const FINAL = { script: "create-baserow-connection-tables.ts", note: "register existing Social and Imported Leads Baserow as connections" };

function host(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set.");
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const rollback = args.includes("--rollback");
  const target = host(url);
  const local = ["localhost", "127.0.0.1", "::1"].includes(target);
  if (apply && !local) {
    const confirmed = args[args.indexOf("--confirm-host") + 1];
    if (!args.includes("--confirm-host") || confirmed !== target) {
      throw new Error(`This is not a local database. Re-run with --confirm-host ${target} once a backup is taken.`);
    }
  }

  const sql = postgres(url, {
    max: 1, onnotice: () => undefined,
    ssl: process.env.DATABASE_SSL === "disable" || local ? false : { rejectUnauthorized: false },
  });
  const present = new Set((await sql<{ name: string }[]>`
    select table_name as name from information_schema.tables where table_schema = 'public' and table_name in ${sql(MIGRATIONS.map((m) => m.marker))}`).map((r) => r.name));
  await sql.end();

  const order = rollback ? [...MIGRATIONS].reverse() : MIGRATIONS;
  console.log(`${rollback ? "Rollback" : "Migrations"} on ${target}${apply ? "" : " (dry run: nothing changes; add --apply)"}`);
  for (const m of order) {
    const state = present.has(m.marker) ? "present" : "missing";
    const action = rollback ? (state === "present" ? "drop" : "skip, not there") : state === "present" ? "re-run, guarded (changes nothing new)" : "create";
    console.log(`  Phase ${String(m.phase).padStart(2)}  ${m.script.padEnd(40)} ${state.padEnd(8)} → ${action}${m.note && !rollback ? `  (${m.note})` : ""}`);
  }
  if (!rollback) console.log(`  then       ${FINAL.script.padEnd(40)}          → ${FINAL.note}`);
  if (!apply) return;

  const steps = rollback ? order.filter((m) => present.has(m.marker)) : [...order, { phase: 1, script: FINAL.script, marker: "", args: [] as string[] }];
  for (const m of steps) {
    const started = performance.now();
    const run = spawnSync(process.execPath, ["run", "--conditions=react-server", `scripts/${m.script}`, ...(rollback ? ["--rollback"] : m.args ?? [])], {
      env: process.env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    });
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    if (run.status !== 0) {
      console.error(`✗ Phase ${m.phase} ${m.script} failed after ${seconds} s; stopped here. Earlier phases are applied; this one rolled back its own transaction.`);
      console.error(`${run.stdout}${run.stderr}`.split("\n").filter(Boolean).slice(-15).join("\n"));
      process.exit(1);
    }
    console.log(`✓ Phase ${m.phase} ${m.script} (${seconds} s)`);
  }
  console.log(rollback ? "Rolled back." : "All migrations applied. Next: scripts/check-organization-scope.ts --contract, then scripts/baserow-rollout-preflight.ts.");
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}

/**
 * Proves the operator's alert emails (src/lib/monitoring/alerts.ts,
 * checks.server.ts) on a throwaway database it creates beside DATABASE_URL:
 *
 *   1. a backup check forced critical (a failed backup recorded) sends
 *      exactly one email to ALERT_EMAIL_TO, naming the check and its runbook row;
 *   2. the next run, still critical, sends nothing (only a change for the worse alerts);
 *   3. cleared and failing again within the hour: still nothing (one per hour);
 *   4. a different check getting worse in that hour still sends its own;
 *   5. without ALERT_EMAIL_TO nothing is sent.
 *
 * No email leaves this machine: the platform mailer has no key here, so it
 * writes each message to the log, which this test reads.
 *
 *   bun run --conditions=react-server scripts/e2e/monitoring-alerts.ts
 *
 * Refuses a non-local DATABASE_URL; drops its database at the end.
 */
import { spawnSync } from "node:child_process";
import postgres from "postgres";

const base = process.env.DATABASE_URL ?? "";
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(base)) {
  console.error("Refusing to run: DATABASE_URL must point at a local database server.");
  process.exit(1);
}
const name = `agentsdr_e2e_alerts_${process.pid}`;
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
    await run();
  } finally {
    // `with (force)` closes this process's own connections to it.
    const drop = postgres(adminUrl.toString(), { ssl, max: 1, onnotice: () => {} });
    await drop.unsafe(`drop database if exists ${name} with (force)`);
    await drop.end();
  }
}

async function run() {
  const { db } = await import("@/lib/db");
  const { sql } = await import("drizzle-orm");
  const { runMonitoringChecks } = await import("@/lib/monitoring/checks.server");

  // Capture what the mailer writes instead of sending.
  const sent: string[] = [];
  const log = console.log;
  const errorLog = console.error;
  const checks = async () => {
    console.log = (...args: unknown[]) => { const line = args.join(" "); if (line.startsWith("[auth/email]")) sent.push(line); };
    console.error = () => {};
    try { return await runMonitoringChecks(); } finally { console.log = log; console.error = errorLog; }
  };
  const emailsSince = (n: number) => sent.slice(n).filter((l) => l.includes("ops@alerts.test"));

  process.env.ALERT_EMAIL_TO = "ops@alerts.test";
  await checks(); // a baseline: everything ok or unknown
  check(emailsSince(0).length === 0, "a healthy database sends no alert");

  console.log("\n1. A failed backup");
  await db.execute(sql`insert into database_backups (kind, ok, detail) values ('diff', false, '{"error":"test"}')`);
  let mark = sent.length;
  await checks();
  const first = emailsSince(mark);
  check(first.length === 1, "exactly one alert email");
  check(first[0].includes('subject="[AgentSDR CRITICAL] Database backup"'), "its subject names the check and CRITICAL");
  check(first[0].includes('Runbook, "WAL archive failing / Backup too old"'), "it names the runbook row");

  console.log("\n2. Still failing on the next run");
  mark = sent.length;
  await checks();
  check(emailsSince(mark).length === 0, "no second email while nothing got worse");

  console.log("\n3. Cleared, then failing again within the hour");
  await db.execute(sql`insert into database_backups (kind, ok, label) values ('full', true, 'test-full')`);
  await checks();
  await db.execute(sql`insert into database_backups (kind, ok, detail) values ('diff', false, '{"error":"again"}')`);
  mark = sent.length;
  await checks();
  check(emailsSince(mark).length === 0, "no email: this check already alerted within the hour");

  console.log("\n4. Another check gets worse in the same hour");
  await db.execute(sql`insert into database_backups (kind, ok, detail) values ('restore_drill', false, '{"message":"test"}')`);
  mark = sent.length;
  await checks();
  const drill = emailsSince(mark);
  check(drill.length === 1 && drill[0].includes("Restore drill"), "the restore drill sends its own email");

  console.log("\n5. Without ALERT_EMAIL_TO");
  delete process.env.ALERT_EMAIL_TO;
  await db.execute(sql`update monitoring_checks set status = 'ok', last_alerted_at = null`);
  mark = sent.length;
  await checks();
  check(sent.length === mark, "nothing is sent");

  console.log(`\n${passed} checks passed. No email left this machine.`);
}

main().then(() => process.exit(0), (error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

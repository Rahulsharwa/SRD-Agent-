/**
 * Phase 14 preflight (docs/baserow-cloud/rollout.md): read-only. The session
 * is opened READ ONLY, so nothing here can write. Answers two questions:
 *
 *  1. Is the platform ready? Every migration present, the tenancy contract
 *     holds, no foreign-key orphans, no recovery hold, no deletion running.
 *  2. Per organization: can its Leads & CRM sync be switched on, or, where it
 *     is on, is it healthy? (connection, structure check, queue, conflicts,
 *     monitoring).
 *
 *   bun run --conditions=react-server scripts/baserow-rollout-preflight.ts [--org <id>] [--skip-contract]
 *
 * Exits 1 when the platform is not ready or a chosen organization is not.
 * Prints ids, names, counts and states; no lead data, no secrets.
 */
import { spawnSync } from "node:child_process";
import postgres from "postgres";
import { MIGRATIONS } from "./baserow-rollout";

type Line = { ok: boolean; warn?: boolean; text: string };
const mark = (l: Line) => (l.ok ? (l.warn ? "!" : "✓") : "✗");

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set.");
  const args = process.argv.slice(2);
  const only = args.includes("--org") ? args[args.indexOf("--org") + 1] : null;
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
  const sql = postgres(url, {
    max: 1, onnotice: () => undefined,
    ssl: process.env.DATABASE_SSL === "disable" || local ? false : { rejectUnauthorized: false },
    connection: { default_transaction_read_only: true },
  });

  const platform: Line[] = [];
  try {
    const tables = new Set((await sql<{ name: string }[]>`select table_name as name from information_schema.tables where table_schema = 'public'`).map((r) => r.name));
    const missing = MIGRATIONS.filter((m) => !tables.has(m.marker));
    platform.push({ ok: !missing.length, text: missing.length ? `migrations missing: ${missing.map((m) => `Phase ${m.phase} ${m.script}`).join(", ")} (scripts/baserow-rollout.ts --apply)` : `all ${MIGRATIONS.length} migrations present` });
    if (missing.length) return finish(platform, [], sql);

    for (const [name, script, extra] of [["tenancy contract", "check-organization-scope.ts", ["--contract"]], ["foreign keys", "check-foreign-keys.ts", []]] as const) {
      if (name === "tenancy contract" && args.includes("--skip-contract")) continue;
      const run = spawnSync(process.execPath, ["run", "--conditions=react-server", `scripts/${script}`, ...extra], { env: process.env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
      const lastLines = `${run.stdout}${run.stderr}`.trim().split("\n").slice(-3).join(" / ");
      platform.push({ ok: run.status === 0, text: `${name}: ${run.status === 0 ? "holds" : `FAILS — ${lastLines}`}` });
    }

    const [hold] = await sql<{ id: string; reason: string; created_at: Date }[]>`select id, reason, created_at from recovery_holds where released_at is null limit 1`;
    platform.push({ ok: !hold, text: hold ? `a recovery hold is open since ${hold.created_at.toISOString()} (${hold.reason}); nothing sends until the recovery run releases it` : "no recovery hold" });
    const deleting = await sql<{ n: number }[]>`select count(*)::int as n from tenant_deletion_jobs where status not in ('completed', 'cancelled')`;
    platform.push({ ok: true, warn: deleting[0].n > 0, text: deleting[0].n ? `${deleting[0].n} organization deletion(s) in progress` : "no organization deletion in progress" });
    const beats = await sql<{ worker: string; minutes: number }[]>`select worker, extract(epoch from now() - max(beat_at)) / 60 as minutes from worker_heartbeats group by worker order by worker`;
    platform.push({
      ok: true, warn: !beats.length || beats.some((b) => b.minutes > 2),
      text: beats.length ? `workers: ${beats.map((b) => `${b.worker} ${b.minutes > 2 ? `silent ${Math.round(b.minutes)} min` : "beating"}`).join(", ")}` : "no worker has beaten yet (expected before the deploy; after it, every loop should beat)",
    });
    const platformChecks = await sql<{ check_key: string; status: string; message: string }[]>`
      select check_key, status, message from monitoring_checks where organization_id is null and status in ('warning', 'critical') order by check_key`;
    for (const c of platformChecks) platform.push({ ok: c.status !== "critical", warn: true, text: `monitoring ${c.check_key}: ${c.message}` });

    // Phase 15 gate: which Baserow instances live connections still use. Before the VPS Baserow goes, none may use its origin.
    const origins = await sql<{ origin: string; n: number }[]>`
      select origin, count(*)::int as n from baserow_connections where disconnected_at is null group by origin order by origin`;
    const selfHosted = origins.filter((o) => o.origin !== "https://api.baserow.io");
    platform.push({ ok: true, warn: selfHosted.length > 0, text: `Baserow in use: ${origins.length ? origins.map((o) => `${o.origin} (${o.n})`).join(", ") : "none"}${selfHosted.length ? " — retire a self-hosted one only when nothing uses it" : ""}` });

    const orgs = await sql<{ id: string; name: string }[]>`select id, name from organizations ${only ? sql`where id = ${only}` : sql``} order by created_at`;
    if (only && !orgs.length) throw new Error(`No organization ${only}.`);
    const reports: { id: string; name: string; verdict: string; ok: boolean; lines: Line[] }[] = [];
    for (const org of orgs) {
      const lines: Line[] = [];
      const [ws] = await sql<{ id: string; status: string; sync_enabled: boolean; connection_id: string; row_limit: number | null; rows_used: number | null }[]>`
        select id, status, sync_enabled, connection_id, row_limit, rows_used from baserow_workspaces where organization_id = ${org.id} and purpose = 'leads_crm'`;
      if (!ws) {
        reports.push({ ...org, ok: true, verdict: "not started (no Leads & CRM workspace assigned)", lines });
        continue;
      }
      const [conn] = await sql<{ name: string; status: string; origin: string; disconnected_at: Date | null; last_error: string | null; last_checked_at: Date | null }[]>`
        select name, status, origin, disconnected_at, last_error, last_checked_at from baserow_connections where organization_id = ${org.id} and id = ${ws.connection_id}`;
      const connOk = Boolean(conn && !conn.disconnected_at && conn.status === "healthy");
      lines.push({ ok: connOk, text: conn ? `connection "${conn.name}" (${conn.origin}): ${conn.disconnected_at ? "disconnected" : conn.status}${conn.last_error ? ` — ${conn.last_error}` : ""}${conn.last_checked_at ? `, checked ${conn.last_checked_at.toISOString()}` : ", never checked"}` : "connection missing" });
      lines.push({ ok: ws.status === "ok", text: `structure check: ${ws.status}${ws.status === "ok" ? "" : " (run the check, then Fix automatically, in Settings → Baserow)"}` });
      if (ws.row_limit !== null) lines.push({ ok: true, warn: (ws.rows_used ?? 0) >= ws.row_limit * 0.8, text: `rows: ${ws.rows_used ?? "?"} of ${ws.row_limit}` });
      const people = await sql<{ n: number }[]>`select count(*)::int as n from people where organization_id = ${org.id}`;
      if (!ws.sync_enabled) lines.push({ ok: true, text: `${people[0].n} people would be queued once (one outbox row each) when sync is switched on` });

      const queue = await sql<{ status: string; n: number; oldest_hours: number | null }[]>`
        select status, count(*)::int as n, extract(epoch from now() - min(created_at)) / 3600 as oldest_hours
        from baserow_sync_outbox where organization_id = ${org.id} and status <> 'synced' group by status order by status`;
      const count = (s: string) => queue.find((q) => q.status === s)?.n ?? 0;
      const conflicts = await sql<{ n: number }[]>`select count(*)::int as n from baserow_sync_conflicts where organization_id = ${org.id} and status = 'open'`;
      const checks = await sql<{ check_key: string; status: string; message: string }[]>`
        select check_key, status, message from monitoring_checks where organization_id = ${org.id} and status in ('warning', 'critical') order by check_key`;
      for (const c of checks) lines.push({ ok: c.status !== "critical", warn: true, text: `monitoring ${c.check_key}: ${c.message}` });

      if (ws.sync_enabled) {
        const oldest = Math.max(0, ...queue.map((q) => q.oldest_hours ?? 0));
        lines.push({ ok: count("dead_letter") === 0, text: `dead letters: ${count("dead_letter")}` });
        lines.push({ ok: count("blocked") === 0, warn: count("blocked") > 0, text: `blocked: ${count("blocked")}${count("blocked") ? " (a credential, permission or row-limit problem; Sync health says which)" : ""}` });
        lines.push({ ok: oldest < 24, text: `queue: ${queue.reduce((n, q) => n + q.n, 0)} waiting, oldest ${oldest.toFixed(1)} h` });
        // Nothing drains the queue without the sync loop: it runs only in production and stops under PAUSE_BASEROW_SYNC.
        const attempted = await sql<{ n: number }[]>`select count(*)::int as n from baserow_sync_outbox where organization_id = ${org.id} and (attempts > 0 or status = 'synced')`;
        const loop = await sql<{ minutes: number }[]>`select extract(epoch from now() - max(beat_at)) / 60 as minutes from worker_heartbeats where worker = 'baserow-sync'`;
        const loopMinutes = loop[0]?.minutes ?? null;
        const waiting = queue.reduce((n, q) => n + q.n, 0);
        if (waiting > 0 && (loopMinutes === null || loopMinutes > 2)) {
          lines.push({ ok: false, text: `the sync loop is not running on this server (${loopMinutes === null ? "it has never beaten" : `silent ${Math.round(loopMinutes)} min`}): nothing drains the queue${attempted[0].n === 0 ? ", and no change has been attempted yet" : ""}. It runs in production only, and not under PAUSE_BASEROW_SYNC` });
        }
        lines.push({ ok: true, warn: conflicts[0].n > 0, text: `open conflicts: ${conflicts[0].n}` });
      }
      const ok = lines.every((l) => l.ok);
      const verdict = ws.sync_enabled ? (ok ? "sync ON, healthy" : "sync ON, needs attention") : ok ? "READY to switch sync on" : "not ready";
      reports.push({ ...org, ok, verdict, lines });
    }
    return finish(platform, reports, sql, only);
  } catch (error) {
    await sql.end();
    throw error;
  }
}

async function finish(platform: Line[], reports: { id: string; name: string; verdict: string; ok: boolean; lines: Line[] }[], sql: postgres.Sql, only: string | null = null) {
  await sql.end();
  console.log("Platform");
  for (const l of platform) console.log(`  ${mark(l)} ${l.text}`);
  const platformOk = platform.every((l) => l.ok);
  for (const r of reports) {
    console.log(`\n${r.name} (${r.id}): ${r.verdict}`);
    for (const l of r.lines) console.log(`  ${mark(l)} ${l.text}`);
  }
  console.log(`\n${platformOk ? "Platform ready." : "Platform NOT ready."}${reports.length ? ` ${reports.filter((r) => r.verdict.startsWith("READY")).length} organization(s) ready to switch on, ${reports.filter((r) => r.verdict.startsWith("sync ON")).length} on.` : ""}`);
  const failing = !platformOk || (only !== null && reports.some((r) => !r.ok));
  process.exit(failing ? 1 : 0);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

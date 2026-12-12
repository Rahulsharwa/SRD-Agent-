/**
 * Rebuilds the analytics roll-ups (campaign_daily_metrics, api_usage_daily)
 * from their sources for a range of days, for one organization or all
 * (docs/baserow-cloud/plan.md §3.7). The nightly job covers the last 35
 * days; use this for a first backfill or an older range. Read-only on
 * business data; safe to re-run.
 *
 *   bun run --conditions=react-server scripts/rebuild-analytics.ts --from 2026-01-01 --to 2026-12-12 [--org <id>]
 */
// bun loads .env.local itself; an explicit DATABASE_URL wins.

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main() {
  const from = arg("from");
  const to = arg("to");
  const only = arg("org");
  const DAY = /^\d{4}-\d{2}-\d{2}$/;
  if (!from || !to || !DAY.test(from) || !DAY.test(to) || from > to) {
    console.error("Usage: --from YYYY-MM-DD --to YYYY-MM-DD [--org <organization id>]");
    process.exit(1);
  }
  const { sql } = await import("drizzle-orm");
  const { db } = await import("@/lib/db");
  const { runInOrganization } = await import("@/lib/tenancy/scope");
  const { rebuildAnalytics } = await import("@/lib/analytics/metrics.server");
  const orgs = only ? [only] : (await db.execute<{ id: string }>(sql`select id from organizations order by created_at`)).map((row) => row.id);
  let failed = 0;
  for (const org of orgs) {
    try {
      const result = await runInOrganization(org, () => rebuildAnalytics({ from, to }));
      console.log(`${org}: daily metrics ${result.campaigns.written} written, ${result.campaigns.zeroed} zeroed; API usage ${result.usage.written} written, ${result.usage.zeroed} zeroed`);
    } catch (error) {
      failed += 1;
      console.error(`${org}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  process.exit(failed ? 1 : 0);
}

void main();

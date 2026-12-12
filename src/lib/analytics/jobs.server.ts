import "server-only";

import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { safeMessage } from "@/lib/social/redact";
import { runInOrganization } from "@/lib/tenancy/scope";
import { dayIn } from "./rules";
import { organizationTimeZone, rebuildAnalytics } from "./metrics.server";

/**
 * The platform jobs that keep the roll-ups current (plan §3.7). The event
 * path refreshes the days an email event touches; everything else (sends,
 * replies, reclassifications, meetings, unsubscribes, API usage) is picked
 * up here:
 *
 *   analytics-refresh  every 10 minutes, yesterday and today
 *   analytics-rebuild  nightly, the last REBUILD_DAYS days (drift)
 *
 * Both run each organization that has campaigns or API usage, each in its
 * own scope; one organization's failure does not stop the others.
 */

export const REBUILD_DAYS = 35;

async function activeOrganizations(): Promise<string[]> {
  const rows = await db.execute<{ id: string }>(sql`
    select o.id from organizations o
     where exists (select 1 from outreach_campaigns c where c.organization_id = o.id)
        or exists (select 1 from api_usage_events u where u.organization_id = o.id)`);
  return rows.map((row) => row.id);
}

const shift = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

export async function runAnalyticsRollups(days: number, now = new Date()): Promise<{ organizations: number; failed: number; rows: number }> {
  let failed = 0;
  let rows = 0;
  const organizations = await activeOrganizations();
  for (const organizationId of organizations) {
    try {
      await runInOrganization(organizationId, async () => {
        const today = dayIn(now, await organizationTimeZone());
        const result = await rebuildAnalytics({ from: shift(today, -(days - 1)), to: today });
        rows += result.campaigns.written + result.campaigns.zeroed + result.usage.written + result.usage.zeroed;
      });
    } catch (error) {
      failed += 1;
      console.error(`[analytics] roll-up for ${organizationId} failed: ${safeMessage(error instanceof Error ? error.message : String(error))}`);
    }
  }
  return { organizations: organizations.length, failed, rows };
}

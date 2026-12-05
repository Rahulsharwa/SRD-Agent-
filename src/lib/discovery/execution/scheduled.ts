import "server-only";

import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { runInOrganization } from "@/lib/tenancy/scope";
import { discoveryFixtureScheduleEnabled } from "./fixture-config";
import { advanceFixture } from "./worker";

/** Called through the existing slot scheduler. This entry point can only process fixture rows. */
export async function runScheduledDiscoveryFixtures() {
  if (!discoveryFixtureScheduleEnabled()) return 0;
  const organizations = await db.execute<{ id: string }>(sql`SELECT id FROM organizations ORDER BY id`);
  let processed = 0;
  for (const org of organizations) {
    processed += await runInOrganization(org.id, async () => {
      const executions = await db.execute<{ id: string; campaign_id: string }>(sql`
        SELECT e.id, e.campaign_id FROM discovery_executions e
        WHERE e.organization_id = ${org.id} AND e.mode = 'fixture'
          AND e.status IN ('queued','running','reconciling','cancelling')
        ORDER BY e.updated_at, e.id LIMIT 25`);
      for (const execution of executions) await advanceFixture(execution.campaign_id, execution.id);
      return executions.length;
    });
  }
  return processed;
}

import "server-only";

import type { NextRequest } from "next/server";

import { internalSchedulerEnabled } from "./config";
import { rolloverStatus } from "./dailyRollover";

/**
 * The job endpoints, when called with the cron secret (an external cron, not
 * a signed-in member running their own organization), share the in-process
 * scheduler's claims, so a cron and the scheduler reaching the same slot run
 * it once. With the scheduler off (INTERNAL_SCHEDULER=false, or not
 * production) they behave exactly as before. `?force=1` skips the dedupe,
 * for a deliberate manual re-run.
 */

function forced(request: NextRequest): boolean {
  const value = request.nextUrl.searchParams.get("force")?.toLowerCase();
  return value === "1" || value === "true";
}

/**
 * For the daily endpoints called by the cron: the organizations to serve.
 * `organizationIds` undefined means every organization (no dedupe); otherwise
 * only those still awaiting today's rollover, with the skipped ones in
 * `alreadyRolledOver` for the response.
 */
export async function cronOrganizationFilter(request: NextRequest): Promise<{ organizationIds?: string[]; alreadyRolledOver?: string[] }> {
  if (!internalSchedulerEnabled() || forced(request)) return {};
  const status = await rolloverStatus();
  if (!status) return {};
  return { organizationIds: status.awaiting, alreadyRolledOver: status.rolledOver };
}

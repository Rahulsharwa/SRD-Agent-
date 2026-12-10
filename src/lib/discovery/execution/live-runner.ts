import "server-only";

import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { ensureCrmDefaults } from "@/lib/crm/defaults";
import { currentOrganizationId, runInOrganization } from "@/lib/tenancy/scope";
import { loadProviderConnection } from "@/lib/v2/provider-config";
import { kickPipeline } from "../pipeline/pipeline.server";
import { liveKeywordAdapter } from "./live-keyword";
import type { ExecutionStatus } from "./types";
import { advanceFixture } from "./worker";

/**
 * Drives a live AI Keyword Discovery run the way the n8n flow did: one Google
 * page (about ten LinkedIn profiles) at a time, PAGE_GAP_MS between pages,
 * each keyword's pages to the end before the next keyword starts. The
 * ordering, page requeueing and stop rules live in the worker
 * (claimBatch / saveKeywordPage); this only keeps stepping it while the
 * process runs. Progress is all in the database, so a run that loses its
 * driver (restart, deploy) resumes from the next page when kicked again.
 */
export const PAGE_GAP_MS = 5_000;
const MAX_IDLE_STEPS = 24;
const driving = new Set<string>();
const moving: readonly ExecutionStatus[] = ["queued", "running", "reconciling", "cancelling"];

export async function apifyToken() {
  return (await loadProviderConnection("apify"))?.secret ?? null;
}

/** Whether this organization can run live keyword discovery (must run inside its scope). */
export async function apifyConnected() {
  return Boolean(await apifyToken());
}

async function executionStatus(executionId: string) {
  const [row] = await db.execute<{ status: ExecutionStatus; mode: string }>(sql`SELECT status, mode
    FROM discovery_executions WHERE id = ${executionId} AND organization_id = ${currentOrganizationId()}`);
  return row ?? null;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Steps one live run until it finishes, pauses, fails or stops making progress. */
export async function driveLiveExecution(campaignId: string, executionId: string,
  options: { gapMs?: number; onStep?: (result: string) => void } = {}) {
  const token = await apifyToken();
  if (!token) return "not_connected" as const;
  await ensureCrmDefaults();
  const adapter = liveKeywordAdapter(token);
  const gap = options.gapMs ?? PAGE_GAP_MS;
  let idle = 0;
  for (;;) {
    const run = await executionStatus(executionId);
    if (!run || run.mode !== "live" || !moving.includes(run.status)) return run?.status ?? "missing";
    const result = await advanceFixture(campaignId, executionId, adapter);
    options.onStep?.(result);
    // New profiles flow on to enrichment while the search continues.
    if (result !== "idle" && result !== "blocked") kickPipeline(campaignId);
    if (result === "blocked") return "blocked" as const;
    idle = result === "idle" ? idle + 1 : 0;
    if (idle >= MAX_IDLE_STEPS) return "idle" as const;
    await wait(gap);
  }
}

/** Starts driving a live run in the background; a second kick while one drives is a no-op. */
export function kickLiveExecution(campaignId: string, executionId: string) {
  if (driving.has(executionId)) return false;
  const organizationId = currentOrganizationId();
  driving.add(executionId);
  void runInOrganization(organizationId, () => driveLiveExecution(campaignId, executionId))
    .catch((error) => console.error("[lead-discovery] live run stopped", executionId, error))
    .finally(() => driving.delete(executionId));
  return true;
}

/** Kicks every live run that is still moving in any organization (the scheduler's discovery-live job). */
export async function resumeLiveExecutions() {
  const runs = await db.execute<{ id: string; campaign_id: string; organization_id: string }>(sql`
    SELECT id, campaign_id, organization_id FROM discovery_executions
    WHERE mode = 'live' AND status IN ('queued','running','reconciling','cancelling')
    ORDER BY updated_at LIMIT 50`);
  let kicked = 0;
  for (const run of runs) {
    if (runInOrganization(run.organization_id, () => kickLiveExecution(run.campaign_id, run.id))) kicked += 1;
  }
  return kicked;
}

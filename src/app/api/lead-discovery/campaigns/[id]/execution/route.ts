import { z } from "zod";
import { requirePermission, withOrgContext } from "@/lib/auth/context";
import { assertSameOriginMutation, CrmRequestError } from "@/lib/crm/http";
import { discoveryFailure } from "@/lib/discovery/http";
import { DiscoveryError } from "@/lib/discovery/store";
import { executionMonitor } from "@/lib/discovery/execution/monitor";
import { discoveryFixturesEnabled } from "@/lib/discovery/execution/fixture-config";
import { acknowledgeIdentityReview, changeExecution, startExecution } from "@/lib/discovery/execution/store";
import { approveSignalHire } from "@/lib/discovery/execution/signalhire-approval";
import { advanceFixture } from "@/lib/discovery/execution/worker";
import { apifyToken, kickLiveExecution } from "@/lib/discovery/execution/live-runner";
import { db } from "@/lib/db";
import { sql } from "drizzle-orm";
import { currentOrganizationId } from "@/lib/tenancy/scope";

type Params = { params: Promise<{ id: string }> };
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("start"), revision: z.number().int().positive().max(2147483647), requestKey: z.uuid() }),
  z.strictObject({ action: z.literal("review_identity"), executionId: z.uuid(), batchId: z.uuid() }),
  z.strictObject({ action: z.literal("approve_signalhire"), executionId: z.uuid(), snapshot: z.string().regex(/^[a-f0-9]{64}$/), selection: z.union([z.literal("all"), z.array(z.string().min(1).max(250)).min(1).max(1000)]) }),
  z.strictObject({ action: z.literal("retry"), executionId: z.uuid(), expectedAttempt: z.number().int().min(1).max(4) }),
  z.strictObject({ action: z.enum(["pause", "resume", "cancel", "advance"]), executionId: z.uuid() }),
]);

export async function GET(request: Request, { params }: Params) {
  try {
    return await withOrgContext(request, async () => {
      const id = z.uuid().parse((await params).id);
      const filter = z.uuid().nullable().parse(new URL(request.url).searchParams.get("executionId"));
      return Response.json(await executionMonitor(id, filter ?? undefined));
    });
  } catch (error) { return discoveryFailure(error); }
}

export async function POST(request: Request, { params }: Params) {
  try {
    assertSameOriginMutation(request);
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      const id = z.uuid().parse((await params).id);
      const input = command.parse(await request.json().catch(() => null));
      if (input.action === "approve_signalhire") {
        await approveSignalHire(id, input.executionId, input.snapshot, input.selection, org.userId);
        return Response.json(await executionMonitor(id, input.executionId));
      }
      if (input.action === "start") {
        const live = await keywordCampaign(id) && !!await apifyToken();
        if (!live && !discoveryFixturesEnabled()) throw new DiscoveryError("Connect Apify (Settings → Integrations) to run AI Keyword Discovery.", 409);
        const result = await startExecution(id, input.revision, input.requestKey, org.userId, undefined, live ? "live" : "fixture");
        if (live) kickLiveExecution(id, result.id);
        return Response.json(await executionMonitor(id, result.id));
      }
      const live = await liveExecution(input.executionId);
      if (!live && !discoveryFixturesEnabled()) throw new DiscoveryError("Fixture controls are disabled. Live discovery is unavailable.", 403);
      if (input.action === "advance") {
        if (live) kickLiveExecution(id, input.executionId);
        else await advanceFixture(id, input.executionId);
      }
      else if (input.action === "review_identity") await acknowledgeIdentityReview(id, input.executionId, input.batchId, org.userId);
      else {
        await changeExecution(id, input.executionId, input.action, org.userId, input.action === "retry" ? input.expectedAttempt : undefined);
        if (live && (input.action === "resume" || input.action === "retry" || input.action === "cancel")) kickLiveExecution(id, input.executionId);
      }
      return Response.json(await executionMonitor(id, input.executionId));
    });
  } catch (error) {
    if (error instanceof CrmRequestError) return Response.json({ error: "Cross-origin discovery request rejected." }, { status: error.status });
    return discoveryFailure(error);
  }
}

async function keywordCampaign(campaignId: string) {
  const [row] = await db.execute<{ method: string | null }>(sql`SELECT v.config->>'method' AS method
    FROM discovery_campaigns c JOIN discovery_config_versions v
      ON v.campaign_id = c.id AND v.revision = c.revision AND v.organization_id = c.organization_id
    WHERE c.id = ${campaignId} AND c.organization_id = ${currentOrganizationId()}`);
  return row?.method === "keyword";
}

async function liveExecution(executionId: string) {
  const [row] = await db.execute<{ mode: string }>(sql`SELECT mode FROM discovery_executions
    WHERE id = ${executionId} AND organization_id = ${currentOrganizationId()}`);
  return row?.mode === "live";
}

import { NextRequest, NextResponse } from "next/server";
import { authContextErrorResponse, withOrgContext } from "@/lib/auth/context";
import { DeletionRequestError, deletionJobFor, requestOrganizationDeletion } from "@/lib/offboarding/jobs.server";
import { DELETION_STEPS } from "@/lib/offboarding/steps";

// Deleting the organization (docs/baserow-cloud/plan.md §3.9). Owners only.
// Once requested, the organization is closed to everyone at once (sign-in
// context, API keys, AI assistants, every outbound send) and the platform job
// `tenant-deletion` works through the steps; the job row outlives it.

function failure(error: unknown): Response {
  const denied = authContextErrorResponse(error);
  if (denied) return denied;
  if (error instanceof DeletionRequestError) return NextResponse.json({ error: error.message }, { status: error.status });
  return NextResponse.json({ error: error instanceof Error ? error.message : "Could not request the deletion" }, { status: 400 });
}

function isOwner(roles: string[]): boolean {
  return roles.includes("owner");
}

// GET /api/organization/deletion: { job: null } or the latest deletion job's status (no evidence detail).
export async function GET(req: NextRequest) {
  try {
    return await withOrgContext(req, async (ctx) => {
      if (!isOwner(ctx.roles)) return NextResponse.json({ error: "Only an owner can see this" }, { status: 403 });
      const job = await deletionJobFor(ctx.organizationId);
      return NextResponse.json({ job: job && { id: job.id, status: job.status, step: DELETION_STEPS[job.step]?.key ?? "done", requestedAt: job.requestedAt } });
    });
  } catch (error) {
    return failure(error);
  }
}

// POST /api/organization/deletion: body { confirmName, deleteBaserowWorkspaces? } → 202 { jobId }.
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { confirmName?: unknown; deleteBaserowWorkspaces?: unknown } | null;
  try {
    return await withOrgContext(req, async (ctx) => {
      if (!isOwner(ctx.roles)) return NextResponse.json({ error: "Only an owner can delete the organization" }, { status: 403 });
      const job = await requestOrganizationDeletion({
        organizationId: ctx.organizationId,
        requestedBy: ctx.userId,
        confirmName: typeof body?.confirmName === "string" ? body.confirmName : "",
        deleteBaserowWorkspaces: body?.deleteBaserowWorkspaces === true,
      });
      return NextResponse.json({ jobId: job.id, status: job.status }, { status: 202 });
    });
  } catch (error) {
    return failure(error);
  }
}

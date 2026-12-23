import { after } from "next/server";
import { z } from "zod";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { IntelligenceError } from "@/lib/outreach/intelligence/errors";
import { draftListQuery, resolveSelection } from "@/lib/outreach/intelligence/drafts";
import { assertCampaign, campaignJobs, cancelGenerationJob, getGenerationJob, kickGenerationJob, MAX_CONCURRENCY, startGenerationJob } from "@/lib/outreach/intelligence/jobs";

type Params = { params: Promise<{ id: string }> };
const selection = z.union([
  z.object({ ids: z.array(z.uuid()).max(5000) }),
  z.object({ all: z.literal(true), except: z.array(z.uuid()).max(5000), filter: draftListQuery }),
]);
const action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start"), kind: z.enum(["generate", "research", "preview"]), steps: z.array(z.number().int().min(1).max(8)).max(8).optional(),
    selection: selection.optional(), concurrency: z.number().int().min(1).max(MAX_CONCURRENCY).optional() }),
  z.object({ action: z.literal("cancel"), jobId: z.uuid() }),
]);

function failure(error: unknown) {
  return authContextErrorResponse(error) ?? Response.json({
    error: error instanceof IntelligenceError ? error.message : error instanceof z.ZodError ? "Check the job fields." : "Could not complete this job action.",
  }, { status: error instanceof IntelligenceError ? error.status : error instanceof z.ZodError ? 400 : 500 });
}

/** GET: the campaign's latest job of each kind, or one job (?job=). Progress for the builder (ADR-006 §8). */
export async function GET(request: Request, { params }: Params) {
  try {
    return await withOrgContext(request, async () => {
      const id = z.uuid().parse((await params).id);
      const job = new URL(request.url).searchParams.get("job");
      if (job) {
        const view = await getGenerationJob(id, z.uuid().parse(job));
        if (!view) throw new IntelligenceError("Job not found.", 404);
        return Response.json({ job: view });
      }
      await assertCampaign(id);
      return Response.json({ jobs: await campaignJobs(id) });
    });
  } catch (error) { return failure(error); }
}

/** POST: start a bulk writing or research job, or cancel one. The job runs on the server after the response. */
export async function POST(request: Request, { params }: Params) {
  try {
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      const id = z.uuid().parse((await params).id);
      const input = action.parse(await request.json());
      if (input.action === "cancel") return Response.json({ job: await cancelGenerationJob(id, input.jobId) });
      const leadIds = input.selection ? await resolveSelection(id, input.selection) : undefined;
      const job = await startGenerationJob(id, { kind: input.kind, steps: input.steps, leadIds, concurrency: input.concurrency,
        createdBy: org.userId, organizationName: org.organizationName });
      if (job.status === "queued") after(() => { void kickGenerationJob(org.organizationId, job.id); });
      return Response.json({ job: await getGenerationJob(id, job.id) }, { status: 202 });
    });
  } catch (error) { return failure(error); }
}

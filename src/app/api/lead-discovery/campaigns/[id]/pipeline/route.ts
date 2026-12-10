import { z } from "zod";
import { requirePermission, withOrgContext } from "@/lib/auth/context";
import { assertSameOriginMutation, CrmRequestError } from "@/lib/crm/http";
import { discoveryFailure } from "@/lib/discovery/http";
import { DiscoveryError } from "@/lib/discovery/store";
import { enqueueExisting, kickPipeline, retryStopped, setPhaseSwitch, setPipelinePaused } from "@/lib/discovery/pipeline/pipeline.server";
import { PIPELINE_PHASES } from "@/lib/discovery/pipeline/types";
import { pipelineView } from "@/lib/discovery/pipeline/view.server";

type Params = { params: Promise<{ id: string }> };
const phase = z.enum(["all", ...PIPELINE_PHASES]);
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.enum(["pause", "resume", "retry", "enqueue_existing", "run"]) }),
  z.strictObject({ action: z.literal("switch"), phase: z.enum(PIPELINE_PHASES), on: z.boolean() }),
]);

async function view(id: string, selected: z.infer<typeof phase>) {
  const result = await pipelineView(id, selected);
  if (!result) throw new DiscoveryError("Campaign not found.", 404);
  return result;
}

export async function GET(request: Request, { params }: Params) {
  try {
    return await withOrgContext(request, async () => {
      const id = z.uuid().parse((await params).id);
      const selected = phase.catch("all").parse(new URL(request.url).searchParams.get("phase") ?? "all");
      return Response.json(await view(id, selected));
    });
  } catch (error) { return discoveryFailure(error); }
}

export async function POST(request: Request, { params }: Params) {
  try {
    assertSameOriginMutation(request);
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      const id = z.uuid().parse((await params).id);
      if (!await pipelineView(id, "all")) throw new DiscoveryError("Campaign not found.", 404);
      const input = command.parse(await request.json().catch(() => null));
      const selected = phase.catch("all").parse(new URL(request.url).searchParams.get("phase") ?? "all");
      switch (input.action) {
        case "pause": await setPipelinePaused(id, true); break;
        case "resume": await setPipelinePaused(id, false); break;
        case "retry": await retryStopped(id); break;
        case "enqueue_existing": await enqueueExisting(id); break;
        case "run": kickPipeline(id); break;
        case "switch": await setPhaseSwitch(id, input.phase, input.on); break;
      }
      return Response.json(await view(id, selected));
    });
  } catch (error) {
    if (error instanceof CrmRequestError) return Response.json({ error: "Cross-origin discovery request rejected." }, { status: error.status });
    return discoveryFailure(error);
  }
}

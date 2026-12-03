import { z } from "zod";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { agentModelConfig, agentModelRole } from "@/lib/agent-models/config";
import { AgentModelConflict, AgentModelValidationError, saveAgentModels } from "@/lib/agent-models/store";

const update = z.object({ baseVersion: z.number().int().min(0).max(2_000_000_000), settings: agentModelConfig });

export async function PUT(request: Request, { params }: { params: Promise<{ agent: string }> }) {
  try {
    return await withOrgContext(request, async (ctx) => {
      requirePermission(ctx, { aiSettings: ["manage"] });
      const agent = agentModelRole.safeParse((await params).agent);
      const data = update.safeParse(await request.json().catch(() => null));
      if (!agent.success || !data.success) return Response.json({ error: "Check the selected models and model settings." }, { status: 400 });
      return Response.json(await saveAgentModels(agent.data, data.data.baseVersion, data.data.settings, ctx.userId));
    });
  } catch (error) {
    return authContextErrorResponse(error) ?? Response.json({
      error: error instanceof AgentModelConflict || error instanceof AgentModelValidationError ? error.message : "Could not save model settings.",
    }, { status: error instanceof AgentModelConflict ? 409 : error instanceof AgentModelValidationError ? 400 : 500 });
  }
}

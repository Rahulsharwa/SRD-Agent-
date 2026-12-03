import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { agentIdSchema, saveWorkflowSchema, type AgentId } from "@/lib/v2/workflow";
import { saveWorkflow, workflowDocument, workflowVersion, WorkflowConflict } from "@/lib/v2/workflow-store";

type Context = { params: Promise<{ agent: string }> };

async function manage(request: Request, { params }: Context, action: (agent: AgentId) => Promise<Response>) {
  try {
    return await withOrgContext(request, async (context) => {
      requirePermission(context, { aiSettings: ["manage"] });
      const agent = agentIdSchema.safeParse((await params).agent);
      if (!agent.success) return Response.json({ error: "Unknown workflow." }, { status: 404 });
      return action(agent.data);
    });
  } catch (error) {
    return authContextErrorResponse(error) ?? Response.json(
      { error: error instanceof WorkflowConflict ? error.message : "The workflow request failed." },
      { status: error instanceof WorkflowConflict ? 409 : 500 },
    );
  }
}

export function GET(request: Request, context: Context) {
  return manage(request, context, async (agent) => {
    const version = new URL(request.url).searchParams.get("version");
    if (version === null) return Response.json(await workflowDocument(agent));
    if (!/^[1-9][0-9]{0,9}$/.test(version) || Number(version) > 2_147_483_647) {
      return Response.json({ error: "Invalid workflow version." }, { status: 400 });
    }
    const graph = await workflowVersion(agent, Number(version));
    return graph ? Response.json(graph) : Response.json({ error: "Version not found." }, { status: 404 });
  });
}

export function PUT(request: Request, context: Context) {
  return manage(request, context, async (agent) => {
    const parsed = saveWorkflowSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? "Invalid workflow." }, { status: 400 });
    const { baseVersion, graph, status } = parsed.data;
    return Response.json(await saveWorkflow(agent, baseVersion, graph, status));
  });
}

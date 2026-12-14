import { z } from "zod";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { agentIdSchema, detectPromptFramework, frameworkFor, promptDraft, promptFrameworks } from "@/lib/agent-prompts/config";
import { promptRouteBudgets } from "@/lib/agent-prompts/budget.server";
import { PromptPreviewError, runPromptPreview } from "@/lib/agent-prompts/preview";
import {
  approvePromptVersion, createPromptDraft, PromptConflict, PromptNotFound, promptVersion,
  promptWorkspace, publishPromptVersion, restorePromptDraft,
} from "@/lib/agent-prompts/store";

const version = z.number().int().min(1).max(2_000_000_000);
const baseVersion = z.number().int().min(0).max(1_999_999_999);
const target = z.union([z.object({ version }), z.object({ draft: promptDraft })]);
const action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save"), baseVersion, draft: promptDraft }),
  z.object({ action: z.literal("restore"), baseVersion, version }),
  z.object({ action: z.literal("approve"), version }),
  z.object({ action: z.literal("publish"), version }),
  z.object({ action: z.literal("proposal"), target, instructions: z.string().trim().min(1).max(5000) }),
  z.object({ action: z.literal("preview"), target, sample: z.string().trim().min(1).max(40_000) }),
]);
type RouteContext = { params: Promise<{ agent: string }> };

function publicFailure(error: unknown) {
  return authContextErrorResponse(error) ?? Response.json({
    error: error instanceof PromptConflict || error instanceof PromptNotFound || error instanceof PromptPreviewError
      ? error.message : "Could not complete the agent workflow request.",
  }, {
    status: error instanceof PromptConflict ? 409 : error instanceof PromptNotFound ? 404 : error instanceof PromptPreviewError ? 422 : 500,
  });
}

export async function GET(request: Request, { params }: RouteContext) {
  try {
    return await withOrgContext(request, async (ctx) => {
      requirePermission(ctx, { aiSettings: ["manage"] });
      const agent = agentIdSchema.safeParse((await params).agent);
      if (!agent.success) return Response.json({ error: "Unknown agent." }, { status: 404 });
      const query = new URL(request.url).searchParams.get("version");
      if (query === null) return Response.json(await promptWorkspace(agent.data));
      const targetVersion = version.safeParse(Number(query));
      if (!targetVersion.success) return Response.json({ error: "Invalid prompt version." }, { status: 400 });
      const revision = await promptVersion(agent.data, targetVersion.data);
      if (!revision) throw new PromptNotFound("No such prompt version.");
      return Response.json(revision);
    });
  } catch (error) { return publicFailure(error); }
}

export async function POST(request: Request, { params }: RouteContext) {
  try {
    return await withOrgContext(request, async (ctx) => {
      requirePermission(ctx, { aiSettings: ["manage"] });
      const agent = agentIdSchema.safeParse((await params).agent);
      if (!agent.success) return Response.json({ error: "Unknown agent." }, { status: 404 });
      const parsed = action.safeParse(await request.json().catch(() => null));
      if (!parsed.success) {
        const issue = parsed.error.issues.find(({ code }) => code === "custom");
        return Response.json({ error: issue?.message ?? "Check the prompt, sample, and action." }, { status: 400 });
      }
      const id = agent.data;
      const data = parsed.data;
      const submitted = data.action === "save" ? data.draft : "target" in data && "draft" in data.target ? data.target.draft : null;
      if (submitted && detectPromptFramework(submitted.systemPrompt) !== frameworkFor(id)) {
        return Response.json({ error: `This agent uses the ${promptFrameworks[frameworkFor(id)].label.toLowerCase()} layout.` }, { status: 400 });
      }
      if (data.action === "preview" || data.action === "proposal") {
        const targetVersion = "version" in data.target ? data.target.version : null;
        const prompt = "draft" in data.target ? data.target.draft : await promptVersion(id, data.target.version);
        if (!prompt) throw new PromptNotFound("No such prompt version.");
        const common = { agent: id, prompt, version: targetVersion, organizationName: ctx.organizationName, signal: request.signal };
        const result = await runPromptPreview(data.action === "proposal"
          ? { ...common, kind: "proposal", instructions: data.instructions }
          : { ...common, kind: "preview", sample: data.sample });
        return Response.json({ result, workspace: await promptWorkspace(id) });
      }
      if (data.action === "publish") {
        const revision = await promptVersion(id, data.version);
        if (!revision) throw new PromptNotFound("No such prompt version.");
        const overflow = (await promptRouteBudgets(id, revision)).filter((route) => !route.fits);
        if (overflow.length) {
          return Response.json({
            error: `This version (~${overflow[0].promptTokens.toLocaleString("en-US")} tokens with a typical record) does not fit the ${overflow.map((route) => `${route.route} model ${route.model}`).join(", ")}. Choose a model with a larger context in Settings → AI models, or shorten the prompt.`,
            code: "prompt_budget_exceeded",
          }, { status: 422 });
        }
      }
      const revision = data.action === "save" ? await createPromptDraft(id, data.baseVersion, data.draft, ctx.userId)
        : data.action === "restore" ? await restorePromptDraft(id, data.baseVersion, data.version, ctx.userId)
          : data.action === "approve" ? await approvePromptVersion(id, data.version, ctx.userId)
            : await publishPromptVersion(id, data.version, ctx.userId);
      return Response.json({ revision, workspace: await promptWorkspace(id) });
    });
  } catch (error) { return publicFailure(error); }
}

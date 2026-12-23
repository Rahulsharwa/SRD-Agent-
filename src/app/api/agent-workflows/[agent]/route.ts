import { z } from "zod";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { agentIdSchema, detectPromptFramework, frameworkFor, promptDraft, promptFrameworks } from "@/lib/agent-prompts/config";
import { promptRouteBudgets } from "@/lib/agent-prompts/budget.server";
import { fixtureTestPassed, previewRequest, PromptPreviewError, publishImpact, runFixtureTest, runPromptPreview } from "@/lib/agent-prompts/preview";
import { changedProtectedSections } from "@/lib/agent-prompts/sections";
import { isV2Agent, v2PackagePrompt } from "@/lib/agent-prompts/v2/agents";
import { V2_FIXTURES } from "@/lib/agent-prompts/v2/fixtures";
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
  z.object({ action: z.literal("request"), target, sample: z.string().trim().min(1).max(40_000) }),
  z.object({ action: z.literal("fixtureTest"), version }),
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
      const search = new URL(request.url).searchParams;
      if (search.has("fixtures")) {
        return Response.json({ fixtures: isV2Agent(agent.data) ? V2_FIXTURES[agent.data].map(({ key, label, record }) => ({ key, label, sample: JSON.stringify(record, null, 2) })) : [] });
      }
      if (search.has("impact")) {
        const impactVersion = version.safeParse(Number(search.get("impact")));
        if (!impactVersion.success) return Response.json({ error: "Invalid prompt version." }, { status: 400 });
        return Response.json({ ...await publishImpact(agent.data, impactVersion.data),
          fixtureTestPassed: isV2Agent(agent.data) ? await fixtureTestPassed(agent.data, impactVersion.data) : null });
      }
      const query = search.get("version");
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
      // V2: the protected sections (3 Available Tools, 10 Output Format) are the package's text.
      if (submitted && isV2Agent(id)) {
        // Either the organization's own rendering of the package or the neutral one (the editor's starter) is accepted.
        const neutral = changedProtectedSections(submitted.systemPrompt, v2PackagePrompt(id, "").systemPrompt);
        const changed = changedProtectedSections(submitted.systemPrompt, v2PackagePrompt(id, ctx.organizationName).systemPrompt)
          .filter((name) => neutral.includes(name));
        if (changed.length) return Response.json({ error: `${changed.join(" and ")} ${changed.length > 1 ? "are" : "is"} fixed for V2 agents. Restore the package text there.` }, { status: 400 });
      }
      if (data.action === "request") {
        const prompt = "draft" in data.target ? data.target.draft : await promptVersion(id, data.target.version);
        if (!prompt) throw new PromptNotFound("No such prompt version.");
        return Response.json({ request: await previewRequest(id, prompt, data.sample, ctx.organizationName) });
      }
      if (data.action === "fixtureTest") {
        if (!isV2Agent(id)) return Response.json({ error: "Fixture tests are for V2 agents." }, { status: 400 });
        const prompt = await promptVersion(id, data.version);
        if (!prompt) throw new PromptNotFound("No such prompt version.");
        const result = await runFixtureTest(id, prompt, data.version, ctx.organizationName, request.signal);
        return Response.json({ result, workspace: await promptWorkspace(id) });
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
        if (isV2Agent(id) && !await fixtureTestPassed(id, data.version)) {
          return Response.json({ error: "Run the package fixture test on this version, and have it pass, before publishing.", code: "fixture_test_required" }, { status: 422 });
        }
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

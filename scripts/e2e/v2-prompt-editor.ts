/**
 * Phase 5 proof on a disposable local database, model stubbed: the V2 prompt
 * editor's server half. The request preview is the live builder's output with
 * protected sections removed; the package fixture test records a run that
 * gates publishing; a failing fixture blocks it; the publish impact counts
 * unsent drafts of other versions; protected sections cannot be changed.
 *
 *   DATABASE_SSL=disable DATABASE_URL=postgres://…@127.0.0.1:…/<throwaway> \
 *     bun run --conditions=react-server scripts/e2e/v2-prompt-editor.ts
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { inV3FirstTouchFormat, recordFromRequest } from "./v2/synthetic";

const url = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost", "::1"].includes(url.hostname)) throw new Error("Refusing to run against a non-local DATABASE_URL.");

const { db } = await import("@/lib/db");
const { runInOrganization } = await import("@/lib/tenancy/scope");
const { gridProviderCredentials, gridProviders } = await import("@/lib/grid/schema");
const { encryptIntegrationCredentials } = await import("@/lib/integrations/credentials");
const { saveByokSettings } = await import("@/lib/ai/byok");
const { approvePromptVersion, createPromptDraft } = await import("@/lib/agent-prompts/store");
const { promptDraft } = await import("@/lib/agent-prompts/config");
const { v2PackagePrompt } = await import("@/lib/agent-prompts/v2/agents");
const { V2_FIXTURES } = await import("@/lib/agent-prompts/v2/fixtures");
const { changedProtectedSections, joinPromptSections, splitPromptSections } = await import("@/lib/agent-prompts/sections");
const { fixtureTestPassed, previewRequest, publishImpact, runFixtureTest } = await import("@/lib/agent-prompts/preview");
const { approveOrganizationProfile } = await import("@/lib/organization-intelligence/store");
const { blankProfile } = await import("@/lib/organization-intelligence/profile");

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`);
  if (!ok) failures += 1;
}

// The model answers each fixture with the package's own output for it; `corrupt` breaks them.
const byRecord = (record: { identity: { enrollment_id: string | null; client_name: string } }) => {
  const pairs = [["agent-02/example-input.json", "agent-02/example-output.json"], ["examples/imtex-first-input.json", "examples/imtex-first-output.json"],
    ["examples/christmas-first-input.json", "examples/christmas-first-output.json"]] as const;
  for (const [input, output] of pairs) {
    const fixture = JSON.parse(readFileSync(`src/lib/agent-prompts/v2/${input}`, "utf8"));
    if (fixture.identity.client_name === record.identity.client_name && fixture.identity.enrollment_id === record.identity.enrollment_id) {
      return inV3FirstTouchFormat(JSON.parse(readFileSync(`src/lib/agent-prompts/v2/${output}`, "utf8")));
    }
  }
  throw new Error("unknown fixture");
};
let corrupt = false;
let modelCalls = 0;
const before = globalThis.fetch;
globalThis.fetch = Object.assign(async (resource: RequestInfo | URL, init?: RequestInit) => {
  const address = new URL(resource instanceof Request ? resource.url : resource);
  if (address.origin !== "https://openrouter.ai") throw new Error(`unexpected network call to ${address.origin}`);
  if (address.pathname.endsWith("/models")) return Response.json({ data: [{ id: "fixture/model", name: "Fixture", context_length: 200000,
    supported_parameters: ["tools"], architecture: { output_modalities: ["text"] }, pricing: { prompt: "0.000001", completion: "0.000002" } }] });
  modelCalls += 1;
  const payload = JSON.parse(String(init?.body));
  const record = recordFromRequest(payload);
  const output = byRecord(record);
  if (corrupt && output.history_draft) output.history_draft.Sequence = 3;
  const tool = payload.tools?.[0]?.function?.name;
  const body = JSON.stringify(output);
  return Response.json({ id: "fixture", model: "fixture/model", usage: { cost: 0.001, total_tokens: 60, prompt_tokens: 40, completion_tokens: 20 }, choices: [{
    finish_reason: tool ? "tool_calls" : "stop",
    message: tool ? { tool_calls: [{ type: "function", function: { name: tool, arguments: body } }] } : { content: body },
  }] });
}, { preconnect: before.preconnect });

const orgId = randomUUID();
const userId = randomUUID();
await db.execute(sql`insert into organizations (id, name, slug, created_at) values (${orgId}::uuid, 'Editor Org', ${`p5-${orgId.slice(0, 8)}`}, now())`);
await db.execute(sql`insert into users (id, name, email, email_verified, created_at, updated_at) values (${userId}, 'Operator', ${`p5-${orgId.slice(0, 8)}@example.test`}, true, now(), now())`);

await runInOrganization(orgId, async () => {
  await approveOrganizationProfile(blankProfile("Editor Org"), 0, userId);
  const [connection] = await db.insert(gridProviders).values({ organizationId: orgId, key: "ai-openrouter-fixture", name: "Fixture", enabled: true,
    config: { aiProviderKey: "openrouter", verification: { status: "verified" } } }).returning();
  await db.insert(gridProviderCredentials).values({ providerId: connection!.id, encryptedPayload: encryptIntegrationCredentials({ apiKey: "fixture-key" }) });
  await saveByokSettings({ connectionId: connection!.id, providers: ["openrouter"], modelsByProvider: { openrouter: ["fixture/model"] },
    defaultModel: { provider: "openrouter", modelId: "fixture/model" }, transcriptionModel: null, byokOnlyConfirmed: false });

  const pkg = v2PackagePrompt("v2FirstTouch", "Editor Org");
  const draft = promptDraft.parse({ ...pkg, summary: "V2 editor test" });
  await createPromptDraft("v2FirstTouch", 0, draft, userId);
  await approvePromptVersion("v2FirstTouch", 1, userId);

  // The request preview is what a live run sends: protected sections removed, the record in the user message.
  const sample = JSON.stringify(V2_FIXTURES.v2FirstTouch[0]!.record);
  const built = await previewRequest("v2FirstTouch", draft, sample, "Editor Org");
  check("the request leaves out the protected sections", !built.editableInstructions.includes("# 3. Available Tools") && !built.editableInstructions.includes("# 10. Output Format")
    && built.editableInstructions.includes("# 7. Campaign-Specific Behaviour"));
  check("the user message carries the record, forced to preview", built.userPrompt.includes('"enrollment_id":"example-enrollment"') && built.userPrompt.includes('"mode":"preview"'));
  check("every configured route is sized", built.routes.length >= 1 && built.routes.every((route) => route.fits), built.routes);

  // Protected sections cannot change; editable ones can.
  const sections = splitPromptSections(draft.systemPrompt);
  const output = sections.find((section) => section.name === "Output Format")!;
  output.body = `${output.body}\nReturn prose instead.\n`;
  check("an edit to section 10 is detected", changedProtectedSections(joinPromptSections(sections), pkg.systemPrompt).includes("Output Format"));

  // Publish gate: no test → blocked; failing test → blocked; passing → allowed.
  check("no fixture test yet: publishing is blocked", !await fixtureTestPassed("v2FirstTouch", 1));
  corrupt = true;
  const failing = await runFixtureTest("v2FirstTouch", draft, 1, "Editor Org", AbortSignal.timeout(60_000));
  check("a corrupted result fails the fixture test", !failing.passed && failing.results.every((result) => result.errors.some((error) => /Sequence must be 0/.test(error))), failing.results.map((r) => r.errors));
  check("a failed test keeps publishing blocked", !await fixtureTestPassed("v2FirstTouch", 1));
  corrupt = false;
  const calls = modelCalls;
  const passing = await runFixtureTest("v2FirstTouch", draft, 1, "Editor Org", AbortSignal.timeout(60_000));
  check("each of the three type fixtures runs once and passes", passing.passed && passing.results.length === 3 && modelCalls - calls === 3, passing.results);
  check("a passing latest test opens publishing", await fixtureTestPassed("v2FirstTouch", 1));
  check("the gate is per version", !await fixtureTestPassed("v2FirstTouch", 2));

  const impact = await publishImpact("v2FirstTouch", 1);
  check("the impact counts unsent drafts of other versions (none here)", impact.drafts === 0 && impact.approved === 0, impact);
});

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);

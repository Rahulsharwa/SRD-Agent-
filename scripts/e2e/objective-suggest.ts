/**
 * "Suggest with AI" for a campaign's Objective, on a disposable local
 * database, through the real Outreach agent runner with a stubbed
 * OpenRouter (no model is called):
 *
 *   DATABASE_SSL=disable DATABASE_URL=postgres://…@127.0.0.1:…/<throwaway> \
 *     bun run --conditions=react-server scripts/e2e/objective-suggest.ts
 *
 * Checks: three objectives come back; the request carries the campaign type,
 * offering, event or occasion and date, the approved company profile and the
 * code-written task; an answer that is not exactly three objectives is refused;
 * nothing is saved anywhere.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";

const url = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost", "::1"].includes(url.hostname)) throw new Error("Refusing to run against a non-local DATABASE_URL.");

const { db } = await import("@/lib/db");
const { runInOrganization } = await import("@/lib/tenancy/scope");
const { gridProviderCredentials, gridProviders } = await import("@/lib/grid/schema");
const { encryptIntegrationCredentials } = await import("@/lib/integrations/credentials");
const { saveByokSettings } = await import("@/lib/ai/byok");
const { approvePromptVersion, createPromptDraft, publishPromptVersion } = await import("@/lib/agent-prompts/store");
const { promptDraft } = await import("@/lib/agent-prompts/config");
const { v2PackagePrompt } = await import("@/lib/agent-prompts/v2/agents");
const { approveOrganizationProfile } = await import("@/lib/organization-intelligence/store");
const { blankProfile } = await import("@/lib/organization-intelligence/profile");
const { suggestObjectives } = await import("@/lib/outreach/intelligence/objective");
const { getPromptTemplate } = await import("@/lib/observability/langfuse");

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`);
  if (!ok) failures += 1;
}

const OBJECTIVES = [
  "Agree to a 15-minute call in January to see how line leads are trained.",
  "Visit stall B4 at the expo for a five-minute walkthrough.",
  "Reply with the one skill gap that costs their plant the most.",
];
let answer: unknown = { objectives: OBJECTIVES };
const requests: { tool: string; system: string; user: string }[] = [];
const before = globalThis.fetch;
globalThis.fetch = Object.assign(async (resource: RequestInfo | URL, init?: RequestInit) => {
  const address = new URL(resource instanceof Request ? resource.url : resource);
  if (address.origin !== "https://openrouter.ai") throw new Error(`unexpected network call to ${address.origin}`);
  if (address.pathname.endsWith("/models")) return Response.json({ data: [{ id: "fixture/model", name: "Fixture", context_length: 200000,
    supported_parameters: ["tools"], architecture: { output_modalities: ["text"] }, pricing: { prompt: "0.000001", completion: "0.000002" } }] });
  const payload = JSON.parse(String(init?.body)) as { tools: { function: { name: string } }[]; messages: { role: string; content: string }[] };
  const tool = payload.tools[0]!.function.name;
  requests.push({ tool, system: payload.messages.find((m) => m.role === "system")?.content ?? "", user: payload.messages.find((m) => m.role === "user")?.content ?? "" });
  return Response.json({ id: "fixture", model: "fixture/model", usage: { cost: 0.001, total_tokens: 60, prompt_tokens: 40, completion_tokens: 20 }, choices: [{
    finish_reason: "tool_calls", message: { tool_calls: [{ type: "function", function: { name: tool, arguments: JSON.stringify(answer) } }] },
  }] });
}, { preconnect: before.preconnect });

const orgId = randomUUID();
const userId = randomUUID();
const company = `Harbourline Training ${orgId.slice(0, 6)}`;
await db.execute(sql`insert into organizations (id, name, slug, created_at) values (${orgId}::uuid, ${company}, ${`obj-${orgId.slice(0, 8)}`}, now())`);
await db.execute(sql`insert into users (id, name, email, email_verified, created_at, updated_at) values (${userId}, 'Operator', ${`op-${orgId.slice(0, 8)}@example.test`}, true, now(), now())`);

await runInOrganization(orgId, async () => {
  await approveOrganizationProfile(blankProfile(company), 0, userId);
  const [connection] = await db.insert(gridProviders).values({ organizationId: orgId, key: "ai-openrouter-fixture", name: "Fixture", enabled: true,
    config: { aiProviderKey: "openrouter", verification: { status: "verified" } } }).returning();
  await db.insert(gridProviderCredentials).values({ providerId: connection!.id, encryptedPayload: encryptIntegrationCredentials({ apiKey: "fixture-key" }) });
  await saveByokSettings({ connectionId: connection!.id, providers: ["openrouter"], modelsByProvider: { openrouter: ["fixture/model"] },
    defaultModel: { provider: "openrouter", modelId: "fixture/model" }, transcriptionModel: null, byokOnlyConfirmed: false });
  // New campaigns are V2: objectives are planning, suggested with the Campaign email plan's prompt and model.
  await createPromptDraft("v2Research", 0, promptDraft.parse({ ...v2PackagePrompt("v2Research", company), summary: "objective e2e" }), userId);
  await approvePromptVersion("v2Research", 1, userId);
  await publishPromptVersion("v2Research", 1, userId);

  const signal = new AbortController().signal;
  const event = await suggestObjectives({ name: "Plant Expo outreach", campaignType: "event", primaryOffering: "Line-lead training",
    eventName: "Plant Expo 2027", eventStart: "2027-01-20", eventEnd: "2027-01-22", eventLocation: "Pune", participationConfirmed: true, timezone: "Asia/Kolkata" }, company, signal);
  const request = requests.at(-1)!;
  const task = (await getPromptTemplate("outreach/objective-suggest")).text;
  check("three objectives come back", event.length === 3 && event.every((text, i) => text === OBJECTIVES[i]), event);
  check("the request uses its own tool and the code-written task", request.tool === "submit_campaign_objectives" && request.system.includes(task.slice(0, 60)));
  check("the request carries the type, offering, event, dates and participation", ["Event Outreach", "Line-lead training", "Plant Expo 2027", "2027-01-20", "Pune", "\"weAreConfirmedToAttend\":true"]
    .every((part) => request.user.includes(part)), request.user.slice(0, 400));
  check("the request carries the approved company profile", request.user.includes(company));

  await suggestObjectives({ campaignType: "occasion", primaryOffering: "Line-lead training", occasionName: "Founders' Day", occasionDate: "2027-02-01", objective: "Say thanks" }, company, signal);
  const occasion = requests.at(-1)!;
  check("an occasion request carries the occasion and keeps the typed objective as the intent", occasion.user.includes("Founders' Day") && occasion.user.includes("2027-02-01")
    && occasion.user.includes("Say thanks") && !occasion.user.includes("\"event\""));

  answer = { objectives: OBJECTIVES.slice(0, 2) };
  const refused = await suggestObjectives({ campaignType: "corporate" }, company, signal).then(() => false, () => true);
  check("an answer that is not exactly three objectives is refused", refused);
  const [{ n }] = await db.execute<{ n: number }>(sql`select count(*)::int as n from outreach_campaigns where organization_id = ${orgId}::uuid`) as unknown as { n: number }[];
  check("nothing was saved", Number(n) === 0);
});

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);

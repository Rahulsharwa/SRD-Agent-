/**
 * V3 phase 7 proof: AI calling is turned off (src/lib/calls/aiCalling.ts), on
 * a disposable local database. Nothing is dialled: calls are only queued rows.
 *
 *   DATABASE_SSL=disable DATABASE_URL=postgres://…@127.0.0.1:…/<throwaway> \
 *     bun run --conditions=react-server scripts/e2e/ai-calling-off.ts
 *
 *  A01  no AI call is placed: startCall for the agent is refused (409), the
 *       engine picks no lead whose next action is a call, no new AI-run
 *       campaign can be created, and rehearsals and voices are gone (410).
 *  A02  what a rep does still works: "Call now" through a calling number is
 *       queued, a rep campaign is created, and the engine still sends a due
 *       WhatsApp step.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { NextRequest } from "next/server";

const url = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost", "::1"].includes(url.hostname)) throw new Error("Refusing to run against a non-local DATABASE_URL.");

const { db } = await import("@/lib/db");
const { runInOrganization } = await import("@/lib/tenancy/scope");
const { AI_CALLING_AVAILABLE, AI_CALLING_OFF_MESSAGE } = await import("@/lib/calls/aiCalling");
const { startCall } = await import("@/lib/calls/sessions");
const { createAiCampaign } = await import("@/lib/calls/aiCampaigns/campaigns.server");
const { pickDueContact } = await import("@/lib/calls/aiCampaigns/engine");
const { DEFAULT_REACH_STEPS, DEFAULT_CHASE_STEPS } = await import("@/lib/calls/aiCampaigns/contract");
const { callCampaignContacts, callCampaignStations, callCampaigns, callingStations } = await import("@/lib/calls/schema");
const { people } = await import("@/lib/leads/schema");
const rehearse = await import("@/app/api/calling/agent/rehearse/route");
const rehearseVoice = await import("@/app/api/calling/agent/rehearse/voice/route");
const rehearseEleven = await import("@/app/api/calling/agent/rehearse/elevenlabs/route");
const voiceSample = await import("@/app/api/calling/agent/voice-sample/route");
const elevenVoices = await import("@/app/api/calling/agent/elevenlabs-voices/route");

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`);
  if (!ok) failures += 1;
}
async function refused(name: string, run: () => Promise<unknown>, pattern: RegExp) {
  try { await run(); check(name, false, "no error"); } catch (error) {
    const { message, status } = error as { message: string; status?: number };
    check(name, pattern.test(message) && (status === undefined || status === 409), { message, status });
  }
}

check("AI calling is off in this build", AI_CALLING_AVAILABLE === false);

const orgId = randomUUID();
await db.execute(sql`insert into organizations (id, name, slug, created_at) values (${orgId}::uuid, 'Calling Org', ${`aioff-${orgId.slice(0, 8)}`}, now())`);

await runInOrganization(orgId, async () => {
  const [station] = await db.insert(callingStations).values({ organizationId: orgId, name: "Number 1", phone: "+919800000001", launcher: "local", status: "active" } as never).returning();
  const [person] = await db.insert(people).values({ organizationId: orgId, source: "fixture", firstName: "Lead", fullName: "Lead One", phone: "+919800000002" } as never).returning();
  const [other] = await db.insert(people).values({ organizationId: orgId, source: "fixture", firstName: "Second", fullName: "Second Lead", phone: "+919800000003" } as never).returning();

  // --- A01: the AI places nothing. ---
  const off = new RegExp(AI_CALLING_OFF_MESSAGE.split(".")[0]!);
  await refused("A01 an AI cloud call is refused", () => startCall({ personId: person!.id, mode: "agent_cloud", stationId: station!.id, agentBrief: "Introduce us." }), off);
  await refused("A01 a new AI-run campaign is refused", () => createAiCampaign({ name: "Agent campaign", caller: "agent" } as never), off);

  for (const [label, handler] of [["rehearse", rehearse.POST], ["rehearse/voice", rehearseVoice.POST], ["rehearse/elevenlabs", rehearseEleven.POST]] as const) {
    const response = await handler(new NextRequest("http://localhost/api/calling/agent/x", { method: "POST", body: "{}" }));
    check(`A01 ${label} answers 410 Gone`, response.status === 410, response.status);
  }
  for (const [label, handler] of [["voice-sample", voiceSample.GET], ["elevenlabs-voices", elevenVoices.GET]] as const) {
    const response = await handler(new NextRequest("http://localhost/api/calling/agent/x"));
    check(`A01 ${label} answers 410 Gone`, response.status === 410, response.status);
  }

  // An AI-run campaign launched before this release: one lead due for a call, one due for a WhatsApp step.
  const [campaign] = await db.insert(callCampaigns).values({ organizationId: orgId, name: "Old agent campaign", runBy: "ai", aiCaller: "agent", status: "active",
    aiLaunchedAt: new Date(), aiSteps: DEFAULT_REACH_STEPS.map((step) => ({ ...step })), aiChaseSteps: DEFAULT_CHASE_STEPS.map((step) => ({ ...step })) } as never).returning();
  await db.insert(callCampaignStations).values({ campaignId: campaign!.id, stationId: station!.id });
  const messageStep = DEFAULT_REACH_STEPS.findIndex((step) => step.kind === "message");
  const past = new Date(Date.now() - 60_000);
  const [callLead] = await db.insert(callCampaignContacts).values({ campaignId: campaign!.id, personId: person!.id, aiStatus: "queued", aiStep: 0, aiNextAt: past } as never).returning();
  check("A01 the engine picks no lead whose next action is a call", await pickDueContact(station!.id, [campaign!.id], new Date(), []) === null);

  // --- A02: a rep's work and WhatsApp steps go on. ---
  const [messageLead] = await db.insert(callCampaignContacts).values({ campaignId: campaign!.id, personId: other!.id, aiStatus: "reaching", aiStep: messageStep, aiNextAt: past } as never).returning();
  const picked = await pickDueContact(station!.id, [campaign!.id], new Date(), []);
  check("A02 the engine still takes a lead whose next step is a WhatsApp message", picked?.id === messageLead!.id && picked?.id !== callLead!.id, picked?.id);

  const repCampaign = await createAiCampaign({ name: "Rep campaign", caller: "rep" } as never);
  check("A02 a rep campaign is created", repCampaign.caller === "rep");

  try {
    const started = await startCall({ personId: person!.id, mode: "agent_cloud", stationId: station!.id, remoteRep: true });
    check("A02 a rep's \"Call now\" through the number is queued", started.call.id.length > 0 && started.call.status === "pending", started.call.status);
  } catch (error) {
    check("A02 a rep's \"Call now\" through the number is queued", false, (error as Error).message);
  }
});

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);

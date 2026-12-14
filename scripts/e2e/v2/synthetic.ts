/**
 * Synthetic V2 agent outputs for the live-path e2e scripts: schema-valid and
 * semantically valid for the record they answer, with new names and text —
 * never the package fixtures' people. Also an OpenRouter-compatible fetch
 * stub that answers the runner's `submit_<agent>` tool call from the record
 * in the request.
 */
import { readFileSync } from "node:fs";
import { renderV2EmailHtml } from "@/lib/outreach/v2/html";
import type { V2Output, V2Record } from "@/lib/outreach/v2/types";

const fixture = <T>(path: string) => JSON.parse(readFileSync(`src/lib/agent-prompts/v2/${path}`, "utf8")) as T;
const RESEARCH = fixture<V2Output>("agent-01/example-output.json");
const FIRST = fixture<V2Output>("agent-02/example-output.json");

type Agent = "v2Research" | "v2FirstTouch" | "v2FollowUp" | "v2Reply";
const NUMBER = { v2Research: 1, v2FirstTouch: 2, v2FollowUp: 3, v2Reply: 4 } as const;

function header(agent: Agent, record: V2Record) {
  return {
    schema_version: "2.0", agent: NUMBER[agent], identity: { ...record.identity },
    campaign: { campaign_type: record.campaign.campaign_type, campaign_name: record.campaign.campaign_name,
      event_name: record.campaign.event_name ?? null, occasion_name: record.campaign.occasion_name ?? null },
  };
}

const intelligence = (techniques: V2Output["sales_intelligence"] extends infer S ? S extends { techniques_used: infer T } ? T : never : never) => ({
  ...FIRST.sales_intelligence!, techniques_used: techniques, evidence_ids: [],
  why_this_person: "Synthetic: the record's role.", why_now: "Synthetic: the campaign timing.",
});

export function researchOutput(record: V2Record): V2Output {
  return { ...structuredClone(RESEARCH), ...header("v2Research", record), action: "research_ready", reason_code: "SYNTHETIC_READY", review_required: false,
    history_draft: null, next_action: { action: "route_to_agent_2", sequence_complete: false, due_at: null, reason: "Synthetic research." } } as V2Output;
}

export function holdOutput(agent: Agent, record: V2Record): V2Output {
  return { ...header(agent, record), action: "hold", reason_code: "SYNTHETIC_HOLD", review_required: true, history_draft: null,
    sales_intelligence: intelligence([{ technique_id: "33", technique: "Lead scoring and next-best action", reason: "Synthetic hold.", location: "state", email_excerpt: null, evidence_ids: [] }]),
    next_action: { action: "human_review", sequence_complete: false, due_at: null, reason: "Synthetic hold." } } as unknown as V2Output;
}

export function firstTouchOutput(record: V2Record, options: { reviewRequired?: boolean } = {}): V2Output {
  const first = record.person.first_name ?? "there";
  const offering = record.campaign.offering ?? "a practical programme";
  const company = record.identity.company_name || "your team";
  const subject = `${first}, ${offering} at ${company}`;
  const body = [
    `Dear ${first},`,
    "I know you're busy and receive a lot of messages, so this will only take 60 seconds to read.",
    `I'm reaching out from ${record.company_knowledge.brand_name} about ${offering} for ${company}. It is a small, testable step rather than a large programme.`,
    "- Pick one task the team should do better within a month.\n- Measure it before and after with a simple checklist.",
    "Would a short conversation about this be useful?",
    "I completely understand if you're too busy to respond. Even a one-line reply would be appreciated.",
    "All the best,",
    record.company_knowledge.approved_signature ?? "",
    record.company_knowledge.required_footer ?? "",
  ].filter(Boolean).join("\n\n");
  return { ...header("v2FirstTouch", record), action: "draft_initial", reason_code: "SYNTHETIC_FIRST", review_required: Boolean(options.reviewRequired),
    history_draft: { Email_Type: "Initial Outreach", Sequence: 0, To: record.person.email, Subject: subject, Body_Text: body, Body_HTML: renderV2EmailHtml(body),
      Thread_ID: null, In_Reply_To: null, References: [] },
    sales_intelligence: intelligence([
      { technique_id: "10", technique: "Tactical empathy", reason: "Respects time.", location: "Opening", email_excerpt: "I know you're busy", evidence_ids: [] },
      { technique_id: "16", technique: "Micro-commitment", reason: "Low-effort question.", location: "CTA", email_excerpt: "Would a short conversation about this be useful?", evidence_ids: [] },
    ]),
    next_action: { action: "queue_for_validation", sequence_complete: false, due_at: null, reason: "Synthetic first touch." } } as unknown as V2Output;
}

export function followUpOutput(record: V2Record): V2Output {
  const stage = record.state.sequence ?? 1;
  const sent = record.history.filter((item) => item.direction === "outbound").sort((a, b) => (a.stage ?? 0) - (b.stage ?? 0));
  const original = sent.find((item) => item.stage === 0)?.subject ?? "your team";
  const ids = sent.map((item) => item.message_id).filter((id): id is string => Boolean(id));
  const first = record.person.first_name ?? "there";
  const body = [
    `Dear ${first},`,
    `A short follow-up (${stage} of 4) with one practical idea.`,
    "- Score each task 0, 1 or 2 by how independently it is done.\n- Review the scores with the manager after two weeks.",
    stage < 4 ? "Would that fit how your team reviews training?" : "I will leave it here; thank you for reading.",
    "All the best,",
    record.company_knowledge.approved_signature ?? "",
    record.company_knowledge.required_footer ?? "",
  ].filter(Boolean).join("\n\n");
  return { ...header("v2FollowUp", record), action: "draft_followup", reason_code: "SYNTHETIC_FOLLOW_UP", review_required: false,
    history_draft: { Email_Type: "Follow-Up", Sequence: stage, To: record.person.email, Subject: `Re: ${original.replace(/^(\s*re:\s*)+/i, "")}`,
      Body_Text: body, Body_HTML: renderV2EmailHtml(body), Thread_ID: sent.find((item) => item.thread_id)?.thread_id ?? null,
      In_Reply_To: ids.at(-1) ?? null, References: ids },
    sales_intelligence: intelligence([
      { technique_id: "25", technique: "Value-added follow-ups", reason: "New value.", location: "Bullets", email_excerpt: "Score each task 0, 1 or 2", evidence_ids: [] },
      { technique_id: "24", technique: "Multi-touch sequencing", reason: "Stage of the sequence.", location: "state", email_excerpt: null, evidence_ids: [] },
    ]),
    next_action: { action: "queue_for_validation", sequence_complete: stage === 4, due_at: null, reason: "Synthetic follow-up." } } as unknown as V2Output;
}

/** The record the runner put in the request (the V2 user prompt's JSON.stringify($json)). */
export function recordFromRequest(payload: { messages: { content: unknown }[] }): V2Record {
  for (const message of payload.messages) {
    const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
    const start = text.indexOf('{"identity"');
    if (start < 0) continue;
    let depth = 0; let inString = false;
    for (let i = start; i < text.length; i += 1) {
      const char = text[i];
      if (inString) { if (char === "\\") i += 1; else if (char === '"') inString = false; continue; }
      if (char === '"') inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}" && --depth === 0) return JSON.parse(text.slice(start, i + 1)) as V2Record;
    }
  }
  throw new Error("No V2 record in the request.");
}

export type Responder = (agent: Agent, record: V2Record) => V2Output;

/** An OpenRouter-compatible fetch: models list, then one tool call per request. Any other host fails the test. */
export function openRouterStub(respond: Responder, onCall?: (agent: Agent, record: V2Record) => void) {
  const before = globalThis.fetch;
  return Object.assign(async (resource: RequestInfo | URL, init?: RequestInit) => {
    const address = new URL(resource instanceof Request ? resource.url : resource);
    if (address.origin !== "https://openrouter.ai") throw new Error(`unexpected network call to ${address.origin}`);
    if (address.pathname.endsWith("/models")) return Response.json({ data: [{ id: "fixture/model", name: "Fixture", context_length: 200000,
      supported_parameters: ["tools"], architecture: { output_modalities: ["text"] }, pricing: { prompt: "0.000001", completion: "0.000002" } }] });
    const payload = JSON.parse(String(init?.body));
    const tool: string = payload.tools[0].function.name;
    const agent = tool.replace(/^submit_/, "") as Agent;
    const record = recordFromRequest(payload);
    onCall?.(agent, record);
    const result = respond(agent, record);
    return Response.json({ id: "fixture", model: "fixture/model", usage: { cost: 0.001, total_tokens: 60, prompt_tokens: 40, completion_tokens: 20 }, choices: [{
      finish_reason: "tool_calls", message: { tool_calls: [{ type: "function", function: { name: tool, arguments: JSON.stringify(result) } }] },
    }] });
  }, { preconnect: before.preconnect });
}

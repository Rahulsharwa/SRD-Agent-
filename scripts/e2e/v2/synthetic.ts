/**
 * Synthetic V2 agent outputs for the live-path e2e scripts: schema-valid and
 * semantically valid for the record they answer, with new names and text —
 * never the package fixtures' people. Also an OpenRouter-compatible fetch
 * stub that answers the runner's `submit_<agent>` tool call from the record
 * in the request.
 */
import { readFileSync } from "node:fs";
import { renderV2EmailHtml } from "@/lib/outreach/v2/html";
import { FIRST_TOUCH_CLOSURE, FIRST_TOUCH_OPENER, FIRST_TOUCH_SIGN_OFF } from "@/lib/outreach/v2/format";
import type { V2Output, V2Record } from "@/lib/outreach/v2/types";

const fixture = <T>(path: string) => JSON.parse(readFileSync(`src/lib/agent-prompts/v2/${path}`, "utf8")) as T;
const RESEARCH = fixture<V2Output>("agent-01/example-output.json");
const FIRST = fixture<V2Output>("agent-02/example-output.json");

type Agent = "v2Research" | "v2Sequence" | "v2FirstTouch" | "v2FollowUp" | "v2Reply";
const NUMBER = { v2Research: 1, v2FirstTouch: 2, v2FollowUp: 3, v2Reply: 4, v2Sequence: 5 } as const;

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

/** The package's first-touch examples predate the V3 format: the same email with its fixed opener and closure. */
const PACKAGE_OPENER = "I know you're busy and receive a lot of messages, so this will only take 60 seconds to read.";
const PACKAGE_CLOSURE = "I completely understand if you're too busy to respond. Even a one-line reply would be appreciated.";
export function inV3FirstTouchFormat<T extends V2Output>(output: T): T {
  const copy = structuredClone(output);
  if (!copy.history_draft) return copy;
  const body = copy.history_draft.Body_Text.replace(PACKAGE_OPENER, FIRST_TOUCH_OPENER).replace(PACKAGE_CLOSURE, FIRST_TOUCH_CLOSURE);
  copy.history_draft = { ...copy.history_draft, Body_Text: body, Body_HTML: renderV2EmailHtml(body) };
  for (const technique of copy.sales_intelligence?.techniques_used ?? []) {
    if (technique.email_excerpt === "I know you're busy") technique.email_excerpt = "I know you're incredibly busy";
  }
  return copy;
}

export function firstTouchOutput(record: V2Record, options: { reviewRequired?: boolean } = {}): V2Output {
  const first = record.person.first_name ?? "there";
  const offering = record.campaign.offering ?? "a practical programme";
  const company = record.identity.company_name || "your team";
  const subject = `${first}, ${offering} at ${company}`;
  const body = [
    `Dear ${first},`,
    FIRST_TOUCH_OPENER,
    `I'm reaching out from ${record.company_knowledge.brand_name} about ${offering} for ${company}. It is a small, testable step rather than a large programme.`,
    "- Pick one task the team should do better within a month.\n- Measure it before and after with a simple checklist.",
    "Would a short conversation about this be useful?",
    FIRST_TOUCH_CLOSURE,
    `${FIRST_TOUCH_SIGN_OFF}\n${record.company_knowledge.approved_signature ?? ""}`.trim(),
    record.company_knowledge.required_footer ?? "",
  ].filter(Boolean).join("\n\n");
  return { ...header("v2FirstTouch", record), action: "draft_initial", reason_code: "SYNTHETIC_FIRST", review_required: Boolean(options.reviewRequired),
    history_draft: { Email_Type: "Initial Outreach", Sequence: 0, To: record.person.email, Subject: subject, Body_Text: body, Body_HTML: renderV2EmailHtml(body),
      Thread_ID: null, In_Reply_To: null, References: [] },
    sales_intelligence: intelligence([
      { technique_id: "10", technique: "Tactical empathy", reason: "Respects time.", location: "Opening", email_excerpt: "I know you're incredibly busy", evidence_ids: [] },
      { technique_id: "16", technique: "Micro-commitment", reason: "Low-effort question.", location: "CTA", email_excerpt: "Would a short conversation about this be useful?", evidence_ids: [] },
    ]),
    next_action: { action: "queue_for_validation", sequence_complete: false, due_at: null, reason: "Synthetic first touch." } } as unknown as V2Output;
}

/** The First-touch writer's answer: its email, or the same genuine blocker as the sequence writer's (an identity conflict). */
export function firstTouchOrHold(record: V2Record, hold: boolean): V2Output {
  return hold ? { ...holdOutput("v2FirstTouch", record), action: "human_review", reason_code: "IDENTITY_CONFLICT" } as V2Output : firstTouchOutput(record);
}

/** Agent 03: the one follow-up that is due, from the sent history: each stage its own bullets and ask; FU4 a final note. */
export function followUpOutput(record: V2Record): V2Output {
  const stage = record.state.sequence ?? 1;
  const sent = record.history.filter((item) => item.direction === "outbound").sort((a, b) => (a.stage ?? 0) - (b.stage ?? 0));
  const original = sent.find((item) => item.stage === 0)?.subject ?? "your team";
  const ids = sent.map((item) => item.message_id).filter((id): id is string => Boolean(id));
  const first = record.person.first_name ?? "there";
  const body = [
    // Worded apart from Agent 05's sample of the same stage, so a copied sample would show.
    `Dear ${first},`, `Building on my earlier note: ${FOLLOW_UP_OPENERS[stage]!}`,
    SEQUENCE_POINTS[stage]!.map((point) => `- ${point}`).join("\n"),
    FOLLOW_UP_ASKS[stage] || "No reply is needed; thank you for reading, and all the best with the year ahead.",
    "All the best,",
    record.company_knowledge.approved_signature ?? "",
    record.company_knowledge.required_footer ?? "",
  ].filter(Boolean).join("\n\n");
  return { ...header("v2FollowUp", record), action: "draft_followup", reason_code: "SYNTHETIC_FOLLOW_UP", review_required: false,
    history_draft: { Email_Type: "Follow-Up", Sequence: stage, To: record.person.email, Subject: `Re: ${original.replace(/^(\s*re:\s*)+/i, "")}`,
      Body_Text: body, Body_HTML: renderV2EmailHtml(body), Thread_ID: sent.find((item) => item.thread_id)?.thread_id ?? null,
      In_Reply_To: ids.at(-1) ?? null, References: ids },
    sales_intelligence: intelligence([
      { technique_id: "25", technique: "Value-added follow-ups", reason: "New value.", location: "Bullets", email_excerpt: SEQUENCE_POINTS[stage]![0], evidence_ids: [] },
      { technique_id: "24", technique: "Multi-touch sequencing", reason: "Stage of the sequence.", location: "state", email_excerpt: null, evidence_ids: [] },
    ]),
    next_action: { action: "queue_for_validation", sequence_complete: stage === 4, due_at: null, reason: "Synthetic follow-up." } } as unknown as V2Output;
}

const FOLLOW_UP_OPENERS = ["", "One practical idea you can use whether or not we talk.", "Here is how that idea looks on a real task.",
  "A common worry is time, so here is a smaller way to start.", "This is my last note on this, so I will keep it short."];
const FOLLOW_UP_ASKS = ["", "Would that fit how your team reviews training?", "Would an example like this help your managers?",
  "Would a one-team trial be easier to agree?", ""];

const SEQUENCE_POINTS = [
  ["Pick one task the team should do better within a month.", "Measure it before and after with a simple checklist."],
  ["Score each task 0, 1 or 2 by how independently it is done.", "Review the scores with the manager after two weeks."],
  ["Walk through one worked example of a single task end to end.", "Compare the checklist before and after that walkthrough."],
  ["If timing is tight, start with a single team rather than all of them.", "Keep the first trial to one month so it stays easy to stop."],
  ["The checklist idea works on its own, with or without us.", "If priorities change later, one line is enough to pick this up again."],
] as const;

/**
 * Agent 05: the whole sequence for the record — five emails, one per angle,
 * each with its own bullets and question. `thin` returns a genuine-blocker hold (an identity conflict; sparse research is never one).
 * With `record.rewrite`, email `rewrite.sequence` is rewritten (its opener says so).
 */
export function sequenceOutput(record: V2Record & { rewrite?: { sequence: number; instruction: string | null } }, options: { thin?: boolean; engagementClaim?: boolean } = {}): V2Output {
  const head = { ...header("v2Sequence", record) };
  if (options.thin) {
    return { ...head, action: "human_review", reason_code: "IDENTITY_CONFLICT", review_required: true, emails: [],
      next_action: { action: "human_review", sequence_complete: false, due_at: null, reason: "Synthetic: the research names a different company from the record." } } as unknown as V2Output;
  }
  const initial = firstTouchOutput(record).history_draft!;
  const first = record.person.first_name ?? "there";
  const angles = ["opportunity", "practical_idea", "proof", "objection", "respectful_close"] as const;
  const openers = ["", "One practical idea you can use whether or not we talk.", "Here is how that idea looks on a real task.",
    "A common worry is time, so here is a smaller way to start.", "This is my last note on this, so I will keep it short."];
  const asks = ["", "Would that fit how your team reviews training?", "Would an example like this help your managers?",
    "Would a one-team trial be easier to agree?", ""];
  const emails = angles.map((angle, sequence) => {
    if (sequence === 0) {
      return { Sequence: 0, angle, Subject: initial.Subject, Body_Text: initial.Body_Text, sales_intelligence: firstTouchOutput(record).sales_intelligence };
    }
    const rewritten = record.rewrite?.sequence === sequence;
    const opener = options.engagementClaim && sequence === 1 ? "Following up on my last email, in case you missed it." : rewritten ? `Rewritten as asked: ${openers[sequence]}` : openers[sequence]!;
    const body = [
      `Dear ${first},`, opener,
      SEQUENCE_POINTS[sequence]!.map((point) => `- ${point}`).join("\n"),
      asks[sequence] || "Thank you for reading, and all the best with the year ahead.",
      "All the best,", record.company_knowledge.approved_signature ?? "", record.company_knowledge.required_footer ?? "",
    ].filter(Boolean).join("\n\n");
    return { Sequence: sequence, angle, Subject: `Re: ${initial.Subject}`, Body_Text: body,
      sales_intelligence: { ...intelligence([
        { technique_id: "25", technique: "Value-added follow-ups", reason: "New value.", location: "Bullets", email_excerpt: SEQUENCE_POINTS[sequence]![0], evidence_ids: [] },
        { technique_id: "24", technique: "Multi-touch sequencing", reason: "Stage of the sequence.", location: "state", email_excerpt: null, evidence_ids: [] },
      ]), new_value: `Synthetic angle ${angle}.` } };
  });
  return { ...head, action: "draft_sequence", reason_code: "SYNTHETIC_SEQUENCE", review_required: false, emails,
    next_action: { action: "await_approval", sequence_complete: false, due_at: null, reason: "Synthetic sequence for approval." } } as unknown as V2Output;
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
export function openRouterStub(respond: Responder, onCall?: (agent: Agent, record: V2Record) => void,
  /** Answers a tool that is not a V2 agent (e.g. submit_lead_research); undefined leaves it to `respond`. */
  other?: (tool: string, payload: unknown) => unknown) {
  const before = globalThis.fetch;
  return Object.assign(async (resource: RequestInfo | URL, init?: RequestInit) => {
    const address = new URL(resource instanceof Request ? resource.url : resource);
    if (address.origin !== "https://openrouter.ai") throw new Error(`unexpected network call to ${address.origin}`);
    if (address.pathname.endsWith("/models")) return Response.json({ data: [{ id: "fixture/model", name: "Fixture", context_length: 200000,
      supported_parameters: ["tools"], architecture: { output_modalities: ["text"] }, pricing: { prompt: "0.000001", completion: "0.000002" } }] });
    const payload = JSON.parse(String(init?.body));
    const tool: string = payload.tools[0].function.name;
    const plain = other?.(tool, payload);
    if (plain !== undefined) {
      return Response.json({ id: "fixture", model: "fixture/model", usage: { cost: 0.001, total_tokens: 60, prompt_tokens: 40, completion_tokens: 20 }, choices: [{
        finish_reason: "tool_calls", message: { tool_calls: [{ type: "function", function: { name: tool, arguments: JSON.stringify(plain) } }] },
      }] });
    }
    const agent = tool.replace(/^submit_/, "") as Agent;
    const record = recordFromRequest(payload);
    onCall?.(agent, record);
    const result = respond(agent, record);
    return Response.json({ id: "fixture", model: "fixture/model", usage: { cost: 0.001, total_tokens: 60, prompt_tokens: 40, completion_tokens: 20 }, choices: [{
      finish_reason: "tool_calls", message: { tool_calls: [{ type: "function", function: { name: tool, arguments: JSON.stringify(result) } }] },
    }] });
  }, { preconnect: before.preconnect });
}

const REPLY = fixture<V2Output>("agent-04/example-output.json");

/**
 * Agent 04 outputs for the record it answers: a reply draft (optionally one
 * that claims a booking), a booking request for the first verified slot, a
 * suppression, or an invalid object (no reply_intelligence) that the runner refuses.
 */
export function replyOutput(record: V2Record, kind: "draft" | "claim_booked" | "book" | "suppress" | "review" | "invalid" = "draft"): V2Output {
  const inbound = record.inbound!;
  const head = { ...header("v2Reply", record), reason_code: `SYNTHETIC_${kind.toUpperCase()}` };
  const routing = { technique_id: "23", technique: "Reply-intent classification", reason: "Reads the reply.", location: "state", email_excerpt: null, evidence_ids: [inbound.event_id] };
  const sales = (uses: object[]) => ({ ...REPLY.sales_intelligence!, techniques_used: uses, evidence_ids: [inbound.event_id] });
  const reply = (over: Record<string, unknown>) => ({ ...REPLY.reply_intelligence!, inbound_event_id: inbound.event_id, ...over });
  if (kind === "invalid") return { ...head, action: "draft_reply", review_required: false, history_draft: null, next_action: { action: "await_approval", sequence_complete: false, due_at: null } } as unknown as V2Output;
  if (kind === "suppress" || kind === "review") {
    return { ...head, action: kind === "suppress" ? "suppress" : "human_review", review_required: kind === "review", history_draft: null, sales_intelligence: sales([routing]),
      reply_intelligence: reply(kind === "suppress" ? { primary_intent: "unsubscribe", suppression_scope: "person_and_address" } : { primary_intent: "legal_or_sensitive" }),
      next_action: { action: kind === "suppress" ? "suppress_person" : "human_review", sequence_complete: false, due_at: null, reason: "Synthetic." } } as unknown as V2Output;
  }
  if (kind === "book") {
    const slot = record.calendar!.slots![0]!;
    return { ...head, action: "request_booking", review_required: false, history_draft: null, sales_intelligence: sales([routing]),
      reply_intelligence: reply({ primary_intent: "slot_selected", meeting_status: "booking_pending", calendar_request: {
        operation: "book", request_id: record.calendar!.request_id, existing_event_id: null, owner_id: null, attendee_email: record.person.email,
        timezone: record.calendar!.timezone ?? null, duration_minutes: 15, preferred_window: null, slot_id: slot.slot_id, start: slot.start, end: slot.end, purpose: "Discuss the programme" } }),
      next_action: { action: "create_calendar_event", sequence_complete: false, due_at: null, reason: "Synthetic." } } as unknown as V2Output;
  }
  const first = record.person.first_name ?? "there";
  const subject = record.history.find((item) => item.stage === 0)?.subject ?? "your team";
  const ids = [...record.history.map((item) => item.message_id), inbound.message_id].filter((id): id is string => Boolean(id));
  const body = [
    `Dear ${first},`,
    kind === "claim_booked" ? "Thank you for the question. Our meeting is booked for Tuesday." : "Thank you for the question. The programme sits beside your current training.",
    "- One task is scored before and after.\n- The manager reviews the scores after two weeks.",
    "Would a short call next week help?",
    "All the best,",
    record.company_knowledge.approved_signature ?? "",
    record.company_knowledge.required_footer ?? "",
  ].filter(Boolean).join("\n\n");
  return { ...head, action: "draft_reply", review_required: false,
    history_draft: { Email_Type: "Reply", Sequence: null, To: record.person.email, Subject: `Re: ${subject.replace(/^(\s*re:\s*)+/i, "")}`, Body_Text: body,
      Body_HTML: renderV2EmailHtml(body), Thread_ID: inbound.thread_id, In_Reply_To: inbound.message_id, References: ids },
    sales_intelligence: sales([
      { technique_id: "22", technique: "Active listening", reason: "Acknowledges the question.", location: "Opening", email_excerpt: "Thank you for the question.", evidence_ids: [inbound.event_id] },
      { technique_id: "27", technique: "Consultative/discovery-led selling", reason: "One low-effort question.", location: "CTA", email_excerpt: "Would a short call next week help?", evidence_ids: [inbound.event_id] },
      routing,
    ]),
    reply_intelligence: reply({ primary_intent: "request_details", meeting_status: record.state.meeting_status ?? "none" }),
    next_action: { action: "queue_for_validation", sequence_complete: false, due_at: null, reason: "Synthetic reply." } } as unknown as V2Output;
}

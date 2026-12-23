/**
 * Server-side checks beyond the JSON Schema (package README "Required
 * server-side checks"), pure. An output that fails any error check is never
 * stored as a usable draft and never executed; warnings are shown to the
 * reviewer.
 */
import type { V2AgentId } from "@/lib/agent-prompts/v2/agents";
import { ROUTING_TECHNIQUES, TECHNIQUE_BY_ID, techniqueNameMatches } from "@/lib/agent-prompts/v2/techniques";
import { actionIssues } from "./actions";
import { v2Bullets, v2HtmlMatchesText } from "./html";
import type { V2Output, V2Record } from "./types";
import { validateV2Sequence, type V2SequenceOutput } from "./sequence";
import { firstTouchFormatIssues, followUpFormatIssues } from "./format";

export type V2Validation = { ok: boolean; errors: string[]; warnings: string[] };

const AGENT_NUMBER: Record<V2AgentId, number> = { v2Research: 1, v2FirstTouch: 2, v2FollowUp: 3, v2Reply: 4, v2Sequence: 5 };
const EMAIL_TYPE = { v2FirstTouch: "Initial Outreach", v2FollowUp: "Follow-Up", v2Reply: "Reply" } as const;
const words = (text: string) => text.split(/\s+/).filter(Boolean).length;
const stripRe = (subject: string) => subject.replace(/^(\s*re:\s*)+/i, "").trim();

/** A booking stated as done: only allowed once the provider has confirmed it. */
const BOOKING_CLAIM = /\b(meeting|call|invitation|invite|slot|appointment)\b[^.?!\n]{0,60}\b(is|has been|was|are)\s+(now\s+)?(booked|confirmed|scheduled|sent)\b|\b(i|we)('ve| have)\s+(booked|scheduled|sent (you )?(an|the) (invite|invitation))\b/i;

/** True when the text states a booking as done. */
export const statesUnconfirmedBooking = (text: string) => BOOKING_CLAIM.test(text);

export function calendarVerified(record: Pick<V2Record, "calendar">) {
  const calendar = record.calendar;
  return Boolean(calendar && calendar.callback_status === "confirmed" && calendar.event_id);
}

/** Ids a justification may cite: evidence, approved assets, the inbound event, calendar slots and history. */
function citableIds(record: V2Record) {
  const ids = new Set<string>();
  for (const evidence of record.evidence ?? []) ids.add(evidence.evidence_id);
  for (const asset of record.assets ?? []) if (asset.approved) ids.add(asset.asset_id);
  if (record.inbound) for (const id of [record.inbound.event_id, record.inbound.provider_id, record.inbound.message_id]) if (id) ids.add(id);
  for (const item of record.history ?? []) for (const id of [item.provider_id, item.message_id]) if (id) ids.add(id);
  for (const slot of record.calendar?.slots ?? []) ids.add(slot.slot_id);
  if (record.calendar?.request_id) ids.add(record.calendar.request_id);
  return ids;
}

export function validateV2Output(agent: V2AgentId, output: V2Output, record: V2Record): V2Validation {
  // Agent 05 is checked as the five per-email outputs it is split into (sequence.ts).
  if (agent === "v2Sequence") return validateV2Sequence(output as unknown as V2SequenceOutput, record);
  const errors: string[] = [];
  const warnings: string[] = [];
  const live = record.context.mode === "live";

  if (output.agent !== AGENT_NUMBER[agent]) errors.push(`The output is from agent ${output.agent}, not ${AGENT_NUMBER[agent]}.`);
  if (live && record.context.fixture) errors.push("A live run cannot use fixture data.");

  // Identity and campaign come from the trusted record, never the model.
  for (const key of ["workspace_id", "campaign_id", "enrollment_id", "person_id", "client_name", "designation", "company_name"] as const) {
    if ((output.identity[key] ?? null) !== (record.identity[key] ?? null)) errors.push(`identity.${key} does not match the record.`);
  }
  if (live && [record.identity.workspace_id, record.identity.campaign_id, record.identity.enrollment_id, record.identity.person_id].some((id) => !id)) {
    errors.push("A live record needs every identifier.");
  }
  for (const key of ["campaign_type", "campaign_name", "event_name", "occasion_name"] as const) {
    if ((output.campaign[key] ?? null) !== (record.campaign[key] ?? null)) errors.push(`campaign.${key} does not match the record.`);
  }

  errors.push(...actionIssues(agent, output));

  if (agent === "v2Research") {
    if (output.history_draft !== null) errors.push("Agent 01 never drafts an email.");
    const research = output.research;
    if (!research) errors.push("Agent 01 must return research.");
    if (research && output.action === "research_ready") {
      if (research.initial_email_strategy?.sequence !== 0) errors.push("The research plan must start with stage 0.");
      const followUps = (research.followup_strategy ?? []).map((plan) => plan.sequence);
      if (JSON.stringify(followUps) !== JSON.stringify([1, 2, 3, 4])) errors.push("The research plan must hold exactly four follow-ups, 1 to 4.");
    }
    for (const technique of research?.selected_techniques ?? []) {
      if (!TECHNIQUE_BY_ID.has(technique.technique_id)) errors.push(`Technique ${technique.technique_id} is not in the register.`);
      else if (!techniqueNameMatches(technique.technique_id, technique.technique)) errors.push(`Technique ${technique.technique_id} is not named "${technique.technique}".`);
    }
    return { ok: errors.length === 0, errors, warnings };
  }

  const draft = output.history_draft;
  if (draft) checkDraft(agent as "v2FirstTouch" | "v2FollowUp" | "v2Reply", draft, record, errors, warnings);
  if (output.sales_intelligence) checkTechniques(output, record, errors);
  else errors.push("A V2 writer must return sales_intelligence.");
  if (agent === "v2Reply") checkReply(output, record, errors);
  return { ok: errors.length === 0, errors, warnings };
}

function checkDraft(agent: "v2FirstTouch" | "v2FollowUp" | "v2Reply", draft: NonNullable<V2Output["history_draft"]>, record: V2Record, errors: string[], warnings: string[]) {
  const live = record.context.mode === "live";
  if (draft.Email_Type !== EMAIL_TYPE[agent]) errors.push(`Email_Type must be ${EMAIL_TYPE[agent]}.`);
  const expectedSequence = agent === "v2FirstTouch" ? 0 : agent === "v2Reply" ? null : record.state.sequence ?? null;
  if (agent === "v2FollowUp" && (expectedSequence === null || expectedSequence < 1 || expectedSequence > 4)) {
    errors.push("A follow-up needs the due stage (1–4) from the record.");
  } else if (draft.Sequence !== expectedSequence) errors.push(`Sequence must be ${expectedSequence}.`);

  if (live) {
    if (!draft.To) errors.push("A live draft needs the verified recipient.");
    else if (draft.To.toLowerCase() !== (record.person.email ?? "").toLowerCase()) errors.push("To is not the record's verified address.");
  } else if (draft.To && draft.To.toLowerCase() !== (record.person.email ?? "").toLowerCase()) errors.push("To is not the record's address.");

  // The HTML that is sent is always rendered from Body_Text (html.ts), never
  // the model's: a different Body_HTML is noted, not a reason to refuse.
  if (!v2HtmlMatchesText(draft.Body_HTML, draft.Body_Text)) warnings.push("The model's Body_HTML differs from the server's rendering of Body_Text; the rendering is what is sent.");
  if (/[*_#`]{2,}|^#+\s/m.test(draft.Body_Text)) errors.push("Body_Text must not contain Markdown.");

  const footer = record.company_knowledge.required_footer;
  if (footer && draft.Body_Text.split(footer).length - 1 !== 1) errors.push("The required footer must appear exactly once.");
  const signature = record.company_knowledge.approved_signature;
  if (signature && !draft.Body_Text.includes(signature)) errors.push("The approved signature is missing.");

  const bullets = v2Bullets(draft.Body_Text);
  if (agent !== "v2Reply" && (bullets.length < 2 || bullets.length > 3)) errors.push("Use exactly 2–3 bullets.");
  if (agent === "v2Reply" && bullets.length > 3) errors.push("A reply uses at most 3 bullets.");

  const core = [signature, footer].reduce<string>((text, part) => (part ? text.replace(part, "") : text), draft.Body_Text);
  const original = record.history.find((item) => item.direction === "outbound" && item.stage === 0)?.subject ?? null;

  if (agent === "v2FirstTouch") {
    if (/^\s*re:/i.test(draft.Subject)) errors.push("A first touch has no Re: subject.");
    // The mandatory format (format.ts): subject, greeting, exact opener and closure, intro, bullets, one question, sign-off.
    errors.push(...firstTouchFormatIssues({ subject: draft.Subject, body: draft.Body_Text }, { signature, footer, firstName: record.person.first_name }));
    if (draft.Thread_ID || draft.In_Reply_To || draft.References.length) errors.push("A first touch has no thread headers.");
    const count = words(core);
    if (count < 40 || count > 170) errors.push(`The first touch is ${count} words; keep it to a 60-second read.`);
    else if (count < 60 || count > 120) warnings.push(`The first touch is ${count} words; 60–120 is the target.`);
  }
  if (agent === "v2FollowUp") {
    if (!/^Re: (?!re:)/i.test(draft.Subject)) errors.push("A follow-up subject has exactly one Re: prefix.");
    if (original && stripRe(draft.Subject) !== stripRe(original)) errors.push("A follow-up keeps the original subject.");
    // The follow-up format (format.ts): no first-touch boilerplate, one question (FU4: a final note), new bullets only.
    const format = followUpFormatIssues({ subject: draft.Subject, body: draft.Body_Text }, { sequence: record.state.sequence ?? null, signature, footer,
      sentBodies: sentBodiesBefore(record, record.state.sequence ?? null) });
    errors.push(...format.errors);
    warnings.push(...format.warnings);
  }
  if (agent === "v2Reply" && !/^Re:/i.test(draft.Subject)) errors.push("A reply keeps the thread's Re: subject.");

  if (agent !== "v2FirstTouch") {
    const thread = record.inbound?.thread_id ?? record.history.find((item) => item.thread_id)?.thread_id ?? null;
    // A pre-written follow-up (Agent 05) gets its thread when it is sent; it carries none until then.
    if (record.context.planned) {
      if (draft.Thread_ID || draft.In_Reply_To || draft.References.length) errors.push("A pre-written follow-up has no thread headers; they are set when it is sent.");
    } else if (live && (!draft.Thread_ID || !draft.In_Reply_To)) errors.push("A live continuation needs the real thread headers.");
    if (draft.Thread_ID && thread && draft.Thread_ID !== thread) errors.push("Thread_ID is not the conversation's thread.");
    const known = new Set<string>(record.history.map((item) => item.message_id).concat(record.inbound?.message_id ?? null).filter((id): id is string => Boolean(id)));
    if (draft.In_Reply_To && !known.has(draft.In_Reply_To)) errors.push("In_Reply_To is not a message of this conversation.");
    if (draft.References.some((id) => !known.has(id))) errors.push("References name a message outside this conversation.");
  }

  if (BOOKING_CLAIM.test(draft.Body_Text) && !calendarVerified(record)) {
    errors.push("The draft states a booking the calendar has not confirmed.");
  }
}

/** The bodies of the emails sent before this follow-up (stages below it), from the record's accepted history. */
export function sentBodiesBefore(record: Pick<V2Record, "history">, sequence: number | null) {
  return record.history.filter((item) => item.direction === "outbound" && item.body_text && (sequence === null || (item.stage ?? 0) < sequence))
    .map((item) => item.body_text!);
}

function checkTechniques(output: V2Output, record: V2Record, errors: string[]) {
  const draft = output.history_draft;
  const ids = citableIds(record);
  for (const use of output.sales_intelligence!.techniques_used) {
    const label = `Technique ${use.technique_id}`;
    if (!TECHNIQUE_BY_ID.has(use.technique_id)) { errors.push(`${label} is not in the register.`); continue; }
    if (!techniqueNameMatches(use.technique_id, use.technique)) errors.push(`${label} is not named "${use.technique}".`);
    if (use.email_excerpt === null) {
      if (draft && !ROUTING_TECHNIQUES.has(use.technique_id)) errors.push(`${label} needs the exact excerpt it applies to.`);
    } else if (!draft) {
      errors.push(`${label} quotes an excerpt but no email was drafted.`);
    } else if (!draft.Body_Text.includes(use.email_excerpt) && !draft.Subject.includes(use.email_excerpt)) {
      errors.push(`${label}'s excerpt does not occur in the subject or body.`);
    }
    for (const id of use.evidence_ids) if (!ids.has(id)) errors.push(`${label} cites ${id}, which is not in the record.`);
  }
  for (const id of output.sales_intelligence!.evidence_ids) if (!ids.has(id)) errors.push(`sales_intelligence cites ${id}, which is not in the record.`);
}

const OPERATION = { request_availability: "availability", request_booking: "book", request_reschedule: "reschedule", request_cancellation: "cancel" } as const;

function checkReply(output: V2Output, record: V2Record, errors: string[]) {
  const reply = output.reply_intelligence;
  if (!reply) { errors.push("Agent 04 must return reply_intelligence."); return; }
  if (!reply.pause_sequence) errors.push("Every reply result keeps the cold sequence paused.");
  if (record.inbound && reply.inbound_event_id !== record.inbound.event_id) errors.push("inbound_event_id is not the event being processed.");
  const optOut = reply.primary_intent === "unsubscribe" || reply.primary_intent === "spam_complaint";
  if (optOut && output.action !== "suppress") errors.push("An unsubscribe or complaint must suppress, with no email.");
  if (output.action === "suppress" && reply.suppression_scope !== "person_and_address") errors.push("Suppression covers the person and the address.");
  if (reply.primary_intent === "hard_bounce" && output.action !== "block_address") errors.push("A hard bounce blocks the address only.");
  if (output.action === "block_address" && reply.suppression_scope !== "address_only") errors.push("block_address is address-only.");
  if (reply.primary_intent === "not_interested" && output.history_draft) errors.push("A clear no closes without another sales email.");

  const operation = OPERATION[output.action as keyof typeof OPERATION];
  if (operation) {
    const request = reply.calendar_request;
    if (!request || request.operation !== operation) errors.push(`${output.action} needs calendar_request.operation=${operation}.`);
    else if (operation === "book") {
      if (!request.request_id || !request.start || !request.end || !request.attendee_email) errors.push("A booking request needs request_id, start, end and attendee_email.");
      if (request.attendee_email && record.person.email && request.attendee_email.toLowerCase() !== record.person.email.toLowerCase()) {
        errors.push("The booking attendee is not the record's person.");
      }
      if (request.slot_id && record.calendar?.slots && !record.calendar.slots.some((slot) => slot.slot_id === request.slot_id && slot.start === request.start && slot.end === request.end)) {
        errors.push("The requested slot is not one of the verified free slots.");
      }
    } else if ((operation === "reschedule" || operation === "cancel") && !request.existing_event_id) {
      errors.push(`A ${operation} needs the existing event id.`);
    }
  } else if (reply.calendar_request) errors.push(`${output.action} does not take a calendar request.`);
  if (reply.meeting_status === "booked" && !calendarVerified(record)) errors.push("meeting_status=booked needs a provider-confirmed event.");
}

/**
 * A person's edit of a V2 draft (pure). The structure rules still hold
 * (errors: the edit is refused); technique excerpts the edit removed make the
 * stored audit stale (warnings, kept beside the draft for the reviewer).
 */
export function checkEditedV2Text(
  agent: "v2FirstTouch" | "v2FollowUp",
  output: { sales_intelligence?: { techniques_used: { technique_id: string; email_excerpt: string | null }[] } | null },
  text: { subject: string; body: string },
  knowledge: { required_footer: string | null; approved_signature: string | null },
  firstName: string | null = null,
  followUp: { sequence: number | null; sentBodies: string[] } | null = null,
) {
  const errors: string[] = [];
  const footer = knowledge.required_footer;
  if (footer && text.body.split(footer).length - 1 !== 1) errors.push(`Keep "${footer}" exactly once.`);
  if (knowledge.approved_signature && !text.body.includes(knowledge.approved_signature)) errors.push("Keep the approved signature.");
  if (/[*_#`]{2,}|^#+\s/m.test(text.body)) errors.push("Remove the Markdown formatting.");
  const bullets = v2Bullets(text.body).length;
  if (bullets < 2 || bullets > 3) errors.push("Keep 2–3 bullets, each on its own line starting with \"- \".");
  if (agent === "v2FollowUp" && !/^Re: (?!re:)/i.test(text.subject)) errors.push("A follow-up subject keeps one \"Re:\".");
  if (agent === "v2FirstTouch" && /^\s*re:/i.test(text.subject)) errors.push("A first touch has no \"Re:\".");
  if (agent === "v2FirstTouch") {
    errors.push(...firstTouchFormatIssues(text, { signature: knowledge.approved_signature, footer: knowledge.required_footer, firstName }));
  }
  if (agent === "v2FollowUp" && followUp) {
    errors.push(...followUpFormatIssues(text, { ...followUp, signature: knowledge.approved_signature, footer: knowledge.required_footer }).errors);
  }
  if (BOOKING_CLAIM.test(text.body)) errors.push("Do not state a booking the calendar has not confirmed.");
  const staleExcerpts = (output.sales_intelligence?.techniques_used ?? [])
    .filter((use) => use.email_excerpt !== null && !text.body.includes(use.email_excerpt) && !text.subject.includes(use.email_excerpt))
    .map((use) => use.technique_id);
  return { errors, staleExcerpts };
}

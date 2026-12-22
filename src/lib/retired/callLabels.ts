/**
 * What the CRM still needs to show calls placed before calling was retired
 * (docs/cleanup-plan.md): the stored values of `call_sessions` and their
 * labels, copied from the old src/lib/calls/contract.ts. Read-only history;
 * nothing places a call any more. Client-safe, no imports.
 */

export const CALL_STATUSES = ["pending", "in_progress", "recorded", "no_recording", "failed"] as const;
export type CallStatus = (typeof CALL_STATUSES)[number];
/** A call in one of these will not change again. */
export const TERMINAL_CALL_STATUSES: readonly CallStatus[] = ["recorded", "no_recording", "failed"];

export type CallDisposition =
  | "no_answer" | "busy" | "not_on_whatsapp" | "wrong_number" | "interested"
  | "meeting_booked" | "callback" | "send_details" | "not_interested" | "do_not_call";

export const CALL_DISPOSITION_LABELS: Record<CallDisposition, string> = {
  no_answer: "No answer",
  busy: "Busy / declined",
  not_on_whatsapp: "Not on WhatsApp",
  wrong_number: "Wrong number",
  interested: "Interested",
  meeting_booked: "Meeting booked",
  callback: "Call back later",
  send_details: "Send details",
  not_interested: "Not interested",
  do_not_call: "Do not call",
};

export type AgentOutcomeKind =
  | "meeting_booked" | "interested" | "human_callback" | "call_back" | "not_interested"
  | "wrong_person" | "do_not_contact" | "no_response" | "other";

export const AGENT_OUTCOME_LABELS: Record<AgentOutcomeKind, string> = {
  meeting_booked: "Meeting agreed",
  interested: "Interested",
  human_callback: "Wants the team to call",
  call_back: "Call back",
  not_interested: "Not interested",
  wrong_person: "Wrong person",
  do_not_contact: "Do not contact",
  no_response: "No response",
  other: "Other",
};

/** As stored in call_sessions.agent_outcome. */
export type AgentOutcome = {
  outcome: AgentOutcomeKind;
  summary: string | null;
  when: string | null;
  whenAt?: string | null;
  recordedAt: string;
};

/** The part of call_sessions.transcript the CRM reads. */
export type CallTranscript = { summary: string | null };

/** AI-campaign lead statuses that were still being worked (call_campaign_contacts.ai_status). */
export const AI_OPEN_STATUSES = ["queued", "reaching", "callback", "chasing"] as const;

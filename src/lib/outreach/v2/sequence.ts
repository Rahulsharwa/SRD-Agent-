/**
 * Agent 05, the Sequence writer (pure). One run writes a recipient's five
 * emails; code splits them into the five per-email outputs the rest of V2
 * already reads (an Agent 02-shaped first touch and four Agent 03-shaped
 * follow-ups), so storage, approval, editing and the send-time checks stay
 * unchanged. Each is held to the same checks as Agents 02/03, plus the
 * sequence's own rules below, which are code, not the model's word.
 */
import { SEQUENCE_ANGLES, type SequenceAngle } from "@/lib/agent-prompts/v2/agent-05/schema";
import { actionIssues } from "./actions";
import { renderV2EmailHtml } from "./html";
import type { V2HistoryItem, V2Output, V2Record } from "./types";
import { validateV2Output, type V2Validation } from "./validate";

export { SEQUENCE_ANGLES, type SequenceAngle };

export type V2SequenceEmail = {
  Sequence: number; angle: SequenceAngle; Subject: string; Body_Text: string;
  sales_intelligence: NonNullable<V2Output["sales_intelligence"]>;
};

export type V2SequenceOutput = {
  schema_version: "2.0"; agent: 5; identity: V2Output["identity"]; campaign: V2Output["campaign"];
  action: "draft_sequence" | "hold" | "stop" | "human_review"; reason_code: string; review_required: boolean;
  emails: V2SequenceEmail[]; next_action: V2Output["next_action"];
};

/**
 * The one place the two numberings meet: the package numbers a sequence's
 * emails 0–4 (Sequence), the campaign numbers its steps 1–5.
 */
export const stepForSequence = (sequence: number) => sequence + 1;
export const sequenceForStep = (step: number) => step - 1;

export const SEQUENCE_LENGTH = SEQUENCE_ANGLES.length;

const ANGLE_LABEL: Record<SequenceAngle, string> = {
  opportunity: "Opportunity", practical_idea: "Practical idea", proof: "Proof", objection: "Objection", respectful_close: "Respectful close",
};
export const angleLabel = (angle: string) => ANGLE_LABEL[angle as SequenceAngle] ?? angle;

/**
 * The record a follow-up is checked against when it is written ahead: its
 * stage, `planned` (no thread headers yet), and — when nothing has been sent —
 * the first email of the same sequence standing in for the original subject.
 */
export function plannedRecord(record: V2Record, sequence: number, firstSubject: string): V2Record {
  const sentFirst = record.history.some((item) => item.direction === "outbound" && item.stage === 0);
  const planned: V2HistoryItem = { stage: 0, direction: "outbound", status: "planned", simulated: true, provider_id: null, message_id: null,
    thread_id: null, sent_at: null, subject: firstSubject, body_text: null };
  return { ...record, context: { ...record.context, planned: true }, state: { ...record.state, sequence },
    history: sentFirst ? record.history : [...record.history, planned] };
}

export type SplitEmail = { step: number; agent: "v2FirstTouch" | "v2FollowUp"; output: V2Output; record: V2Record; angle: SequenceAngle };

/** The five per-email outputs, each with the record it must pass. */
export function splitSequence(output: V2SequenceOutput, record: V2Record): SplitEmail[] {
  const first = output.emails.find((email) => email.Sequence === 0)?.Subject ?? "";
  return output.emails.map((email) => {
    const initial = email.Sequence === 0;
    const agent = initial ? "v2FirstTouch" as const : "v2FollowUp" as const;
    const emailRecord = initial ? record : plannedRecord(record, email.Sequence, first);
    const split: V2Output = {
      schema_version: "2.0", agent: initial ? 2 : 3, identity: output.identity, campaign: output.campaign,
      action: initial ? "draft_initial" : "draft_followup", reason_code: output.reason_code, review_required: output.review_required,
      history_draft: { Email_Type: initial ? "Initial Outreach" : "Follow-Up", Sequence: email.Sequence, To: record.person.email,
        Subject: email.Subject, Body_Text: email.Body_Text, Body_HTML: renderV2EmailHtml(email.Body_Text), Thread_ID: null, In_Reply_To: null, References: [] },
      sales_intelligence: email.sales_intelligence,
      next_action: { ...output.next_action, sequence_complete: false, due_at: null },
    };
    return { step: stepForSequence(email.Sequence), agent, output: split, record: emailRecord, angle: email.angle };
  });
}

// --- The sequence's own rules (code checks) ---

/** Words that say the recipient opened, read, saw, missed or ignored something, or has not answered. */
const ENGAGEMENT_CLAIM = new RegExp([
  String.raw`\byou(?: may| might)?(?: have|'ve)? (?:opened|read|seen|viewed|ignored|missed|skipped|overlooked)\b`,
  String.raw`\b(?:haven't|have not|hasn't|has not|didn't|did not) (?:yet )?(?:heard|had a chance|replied|responded|gotten back|got back|read|opened|seen)\b`,
  String.raw`\bnot heard (?:back|from you)\b`, String.raw`\bno (?:reply|response|answer) (?:yet|from you)\b`,
  String.raw`\bmy (?:previous|earlier|prior) (?:email|message|note|mail)\b`, String.raw`\b(?:about|in|since) my last (?:email|message|note|mail)\b`,
  String.raw`\b(?:following|circling|checking) (?:up|back) on my\b`, String.raw`\bbump(?:ing)? (?:this|my)\b`,
  String.raw`\bfloat(?:ing)? this\b`, String.raw`\bin case (?:you )?missed\b`, String.raw`\btop of your inbox\b`,
].join("|"), "i");

const PLACEHOLDER = /\[[^\]\n]{1,40}\]|\{\{[^}]*\}\}|<[A-Z][A-Za-z _]{1,30}>|\b(?:TBD|TODO|XXX)\b|lorem ipsum/i;
/** Figures a reader takes as a claim: percentages, multiples and money. */
const FIGURE = /\d[\d,.]*\s?%|\b\d+(?:\.\d+)?x\b|[$€£₹]\s?\d[\d,.]*|\b\d[\d,.]*\s?(?:percent|times)\b/gi;
const URL = /\bhttps?:\/\/\S+/gi;
const squash = (text: string) => text.toLowerCase().replace(/\s+/g, "");

/** The email without the approved signature and footer: what the writer wrote. */
function core(text: string, record: V2Record) {
  return [record.company_knowledge.approved_signature, record.company_knowledge.required_footer]
    .reduce<string>((body, part) => (part ? body.replace(part, "") : body), text);
}

/** Every approved source a figure may come from. */
function approvedMaterial(record: V2Record) {
  return squash(JSON.stringify([record.evidence, record.assets.filter((asset) => asset.approved), record.research ?? null, record.campaign,
    record.company_knowledge.approved_claims, record.company_knowledge.approved_offers, record.company_knowledge.approved_prices]));
}

export function sequenceIssues(emails: Pick<V2SequenceEmail, "Sequence" | "angle" | "Subject" | "Body_Text">[], record: V2Record): string[] {
  const issues: string[] = [];
  const order = emails.map((email) => email.Sequence);
  if (emails.length !== SEQUENCE_LENGTH || order.some((sequence, index) => sequence !== index)) {
    issues.push(`Write exactly ${SEQUENCE_LENGTH} emails, Sequence 0 to 4 in order.`);
  }
  const angles = emails.map((email) => email.angle);
  if (new Set(angles).size !== angles.length) issues.push("Each email needs its own angle; one is repeated.");
  emails.forEach((email, index) => {
    if (SEQUENCE_ANGLES[index] && email.angle !== SEQUENCE_ANGLES[index]) issues.push(`Email ${index + 1} takes the ${angleLabel(SEQUENCE_ANGLES[index]!)} angle.`);
  });
  const material = approvedMaterial(record);
  const bullets = new Map<string, number>();
  for (const email of emails) {
    const label = `Email ${stepForSequence(email.Sequence)}`;
    const text = core(email.Body_Text, record);
    if (PLACEHOLDER.test(`${email.Subject}\n${text}`)) issues.push(`${label} has an unfilled placeholder.`);
    const questions = (text.replace(URL, "").match(/\?/g) ?? []).length;
    if (email.Sequence < 4 && questions !== 1) issues.push(`${label} must ask exactly one question (it asks ${questions}).`);
    if (email.Sequence === 4 && questions > 1) issues.push(`${label} may ask at most one question.`);
    if (email.Sequence > 0 && ENGAGEMENT_CLAIM.test(text)) issues.push(`${label} must not say or imply the recipient opened, read, missed or ignored an email.`);
    for (const figure of text.match(FIGURE) ?? []) {
      if (!material.includes(squash(figure))) issues.push(`${label} states "${figure.trim()}", which no approved claim or research holds.`);
    }
    for (const line of text.split("\n").filter((row) => /^\s*-\s+/.test(row))) {
      const key = line.replace(/^\s*-\s+/, "").trim().toLowerCase();
      const seen = bullets.get(key);
      if (seen !== undefined && seen !== email.Sequence) issues.push(`${label} repeats a bullet of email ${stepForSequence(seen)}.`);
      else bullets.set(key, email.Sequence);
    }
  }
  return issues;
}

/**
 * Agent 05's whole check: identity and action rules, the sequence's own
 * rules, and every email against the Agent 02/03 checks on its record.
 */
export function validateV2Sequence(output: V2SequenceOutput, record: V2Record, options: { only?: number } = {}): V2Validation {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (output.agent !== 5) errors.push(`The output is from agent ${output.agent}, not 5.`);
  for (const key of ["workspace_id", "campaign_id", "enrollment_id", "person_id", "client_name", "designation", "company_name"] as const) {
    if ((output.identity[key] ?? null) !== (record.identity[key] ?? null)) errors.push(`identity.${key} does not match the record.`);
  }
  for (const key of ["campaign_type", "campaign_name", "event_name", "occasion_name"] as const) {
    if ((output.campaign[key] ?? null) !== (record.campaign[key] ?? null)) errors.push(`campaign.${key} does not match the record.`);
  }
  const emails = output.emails ?? [];
  errors.push(...actionIssues("v2Sequence", { action: output.action, history_draft: emails.length ? emails : null, next_action: output.next_action }));
  if (output.action !== "draft_sequence") return { ok: errors.length === 0, errors, warnings };

  // A rewrite answers for its own email: the four kept ones were checked (or sent) before.
  const mine = (issue: string) => options.only === undefined || issue.startsWith(`Email ${stepForSequence(options.only)} `);
  errors.push(...sequenceIssues(emails, record).filter(mine));
  for (const email of splitSequence(output, record)) {
    if (options.only !== undefined && email.step !== stepForSequence(options.only)) continue;
    const result = validateV2Output(email.agent, email.output, email.record);
    errors.push(...result.errors.filter((error) => !error.startsWith("identity.") && !error.startsWith("campaign.")).map((error) => `Email ${email.step}: ${error}`));
    warnings.push(...result.warnings.map((warning) => `Email ${email.step}: ${warning}`));
  }
  return { ok: errors.length === 0, errors: [...new Set(errors)], warnings };
}

/**
 * A rewrite of one email keeps the other four exactly as they were: the
 * model's copies of them are discarded, whatever it returned.
 */
export function mergeRewrite(output: V2SequenceOutput, sequence: number, current: (V2SequenceEmail | null)[]): V2SequenceOutput {
  const written = new Map(output.emails.map((email) => [email.Sequence, email]));
  const emails = SEQUENCE_ANGLES.map((_, index) => (index === sequence ? written.get(index) : current[index] ?? written.get(index)) ?? null)
    .filter((email): email is V2SequenceEmail => email !== null);
  return { ...output, emails };
}

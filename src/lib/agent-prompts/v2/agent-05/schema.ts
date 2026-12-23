/**
 * Agent 05's output contract (Draft-07), derived from Agent 03's so the
 * identity, campaign, technique audit and next action stay one definition.
 * Agent 05 writes the five emails as text only: thread headers are set when
 * a follow-up is sent and the HTML is rendered from Body_Text.
 */
import followUp from "../agent-03/output-schema.json";

/** The fixed angle of each email, Sequence 0–4. */
export const SEQUENCE_ANGLES = ["opportunity", "practical_idea", "proof", "objection", "respectful_close"] as const;
export type SequenceAngle = (typeof SEQUENCE_ANGLES)[number];

const base = followUp.properties;

export const sequenceOutputSchema = {
  $schema: "http://json-schema.org/draft-07/schema#",
  title: "Agent 05 V2.0 Output",
  type: "object",
  properties: {
    schema_version: { enum: ["2.0"] },
    agent: { enum: [5] },
    identity: base.identity,
    campaign: base.campaign,
    action: { enum: ["draft_sequence", "hold", "stop", "human_review"] },
    reason_code: { type: "string", minLength: 1 },
    review_required: { type: "boolean" },
    emails: {
      type: "array", minItems: 0, maxItems: 5,
      items: {
        type: "object",
        properties: {
          Sequence: { enum: [0, 1, 2, 3, 4] },
          angle: { enum: [...SEQUENCE_ANGLES] },
          Subject: { type: "string", minLength: 1 },
          Body_Text: { type: "string", minLength: 1 },
          sales_intelligence: base.sales_intelligence,
        },
        required: ["Sequence", "angle", "Subject", "Body_Text", "sales_intelligence"],
        additionalProperties: false,
      },
    },
    next_action: base.next_action,
  },
  required: ["schema_version", "agent", "identity", "campaign", "action", "reason_code", "review_required", "emails", "next_action"],
  additionalProperties: false,
} as const;

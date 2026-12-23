/**
 * The V2.0 input record (package README "Input contract") and the shapes of
 * the agents' outputs that server code reads. Built only from trusted rows
 * (`record.ts`); the model never supplies an id.
 */
export type V2CampaignType = "Corporate Outreach" | "Event Outreach" | "Occasion Outreach";

export type V2Evidence = {
  evidence_id: string; fact: string; source_url: string | null; source_type: string;
  published_at: string | null; checked_at: string | null; confidence: string; verification: string;
};

export type V2HistoryItem = {
  stage: number | null; direction: "outbound" | "inbound"; status: string; simulated?: boolean;
  provider_id: string | null; message_id: string | null; thread_id: string | null; sent_at: string | null;
  subject: string | null; body_text: string | null;
};

export type V2Record = {
  identity: {
    workspace_id: string | null; campaign_id: string | null; enrollment_id: string | null; person_id: string | null;
    client_name: string; designation: string | null; company_name: string;
  };
  /** planned: a follow-up checked as written ahead by Agent 05, before the emails before it are sent. */
  context: { now: string; mode: "live" | "preview"; fixture: boolean; timezone?: string; planned?: boolean };
  person: { first_name: string | null; email: string | null; email_verified: boolean; role_verified: boolean };
  account?: { domain: string | null; website: string | null; tier: number | null };
  campaign: {
    campaign_type: V2CampaignType; campaign_name: string; event_name: string | null; occasion_name: string | null;
    objective: string | null; offering: string | null; brief: string | null; additional_instructions: string | null;
    language?: string | null; tone?: string | null; approved: boolean; approval_mode: "manual" | "auto"; timezone: string;
    event_start: string | null; event_end: string | null; event_location: string | null; participation_confirmed: boolean;
    stall_number?: string | null; occasion_date: string | null; followup_days?: number[]; min_gap_hours?: number | null;
    experiment?: unknown;
  };
  company_knowledge: {
    brand_name: string; website: string | null; approved_offers: unknown[]; approved_claims: unknown[]; approved_prices: unknown[];
    approved_signature: string | null; required_footer: string | null; sender_verified: boolean;
  };
  evidence: V2Evidence[];
  assets: Array<{ asset_id: string; approved: boolean; type: string; content: string }>;
  research?: unknown;
  history: V2HistoryItem[];
  state: Record<string, unknown> & { sequence?: number | null; meeting_status?: string | null };
  inbound?: {
    event_id: string; provider_id: string | null; message_id: string | null; thread_id: string | null; sender_email: string | null;
    received_at: string | null; latest_text: string; processing_status: string; quoted_text: string | null; callback: boolean;
  } | null;
  calendar?: (Record<string, unknown> & {
    request_id?: string | null; event_id?: string | null; callback_status?: string | null;
    slots?: Array<{ slot_id: string; start: string; end: string }>;
  }) | null;
};

export type V2HistoryDraft = {
  Email_Type: "Initial Outreach" | "Follow-Up" | "Reply"; Sequence: number | null; To: string | null;
  Subject: string; Body_Text: string; Body_HTML: string; Thread_ID: string | null; In_Reply_To: string | null; References: string[];
};

export type V2TechniqueUse = {
  technique_id: string; technique: string; location: string; email_excerpt: string | null; reason: string; evidence_ids: string[];
};

export type V2Output = {
  schema_version: "2.0"; agent: 1 | 2 | 3 | 4;
  identity: V2Record["identity"];
  campaign: { campaign_type: V2CampaignType; campaign_name: string; event_name: string | null; occasion_name: string | null };
  action: string; reason_code: string; review_required: boolean;
  history_draft: V2HistoryDraft | null;
  research?: Record<string, unknown> & {
    selected_techniques?: Array<{ technique_id: string; technique: string; reason: string }>;
    initial_email_strategy?: { sequence: number } | null;
    followup_strategy?: Array<{ sequence: number }> | null;
  };
  sales_intelligence?: Record<string, unknown> & { techniques_used: V2TechniqueUse[]; evidence_ids: string[] };
  reply_intelligence?: {
    inbound_event_id: string | null; primary_intent: string; secondary_intents: string[]; buyer_request: string;
    questions_answered: string[]; qualification: Record<string, string | null>; pause_sequence: boolean;
    suppression_scope: "person_and_address" | "address_only" | "none"; meeting_status: string;
    calendar_request: null | {
      operation: "availability" | "book" | "reschedule" | "cancel"; request_id: string | null; existing_event_id: string | null;
      owner_id: string | null; attendee_email: string | null; timezone: string | null; duration_minutes: number | null;
      preferred_window: string | null; slot_id: string | null; start: string | null; end: string | null; purpose: string;
    };
  };
  next_action: { action: string; sequence_complete: boolean; due_at: string | null; reason?: string };
};

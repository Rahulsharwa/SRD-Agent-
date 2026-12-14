/**
 * The V2 input record (package README "Input contract"), built only from
 * trusted rows (pure). Every identifier comes from the database, never the
 * model; the same builder serves preview and live, which differ only in
 * `context.mode`.
 */
import type { Brief } from "../intelligence/types";
import { CAMPAIGN_TYPE_LABEL, type CampaignContext } from "./context";
import type { V2Evidence, V2HistoryItem, V2Record } from "./types";

/** The opt-out line every V2 email carries once (the package's footer); the send adds the unsubscribe link. */
export const V2_REQUIRED_FOOTER = "Reply stop to end follow-ups.";

/** What the platform appends to a sent body (render.ts appendUnsubscribeFooter); history shows the text without it. */
const UNSUBSCRIBE_FOOTER = /\n\n---\nDon't want to hear from us again\? Unsubscribe: \S+\s*$/;
export function withoutUnsubscribeFooter(body: string) {
  return body.replace(UNSUBSCRIBE_FOOTER, "");
}

export type RecordProfile = {
  company: { name: string; website: string; proof: string };
  sales: { valuePropositions: string; differentiation: string };
  communication: { language: string; tone: string; signature: string };
  services: { name: string }[];
};

export type SentEmail = {
  stepNumber: number; subject: string | null; body: string | null; sentAt: Date | null;
  providerId: string | null; messageId: string | null; threadId: string | null;
};

export type V2RecordInput = {
  organizationId: string; organizationName: string;
  campaign: { id: string; name: string; status: string; context: CampaignContext; brief: Brief; approved: boolean; mode: "manual" | "automatic"; revision: number };
  lead: { id: string; personId: string };
  person: { firstName: string | null; lastName: string | null; fullName: string | null; title: string | null; email: string | null };
  company: { name: string | null; domain: string | null } | null;
  profile: RecordProfile | null;
  facts: { id: string; text: string }[];
  /** Grounded, verified research backs the facts (research store). */
  factsVerified: boolean;
  emailVerified: boolean;
  senderVerified: boolean;
  mode: "live" | "preview";
  now: Date;
  /** The stage this run is for: 0–4, or null for research. */
  stage: number | null;
  dueAt: Date | null;
  minGapSatisfied: boolean;
  pendingSend: boolean;
  history: SentEmail[];
  research: unknown;
};

const lines = (...values: string[]) => values.flatMap((value) => value.split(/\n+/)).map((line) => line.replace(/^[-•*]\s*/, "").trim()).filter(Boolean);

export function v2Evidence(facts: { id: string; text: string }[], verified: boolean): V2Evidence[] {
  return facts.map((fact) => ({
    evidence_id: fact.id, fact: fact.text, source_url: null,
    source_type: fact.id.startsWith("contact-") ? "operator_input" : "research",
    published_at: null, checked_at: null,
    confidence: verified && !fact.id.startsWith("contact-") ? "medium" : "low",
    verification: verified && !fact.id.startsWith("contact-") ? "verified" : "supplied_unverified",
  }));
}

export function v2History(emails: SentEmail[]): V2HistoryItem[] {
  return [...emails].sort((a, b) => a.stepNumber - b.stepNumber).map((email) => ({
    stage: email.stepNumber - 1, direction: "outbound" as const, status: "accepted",
    provider_id: email.providerId, message_id: email.messageId, thread_id: email.threadId,
    sent_at: email.sentAt?.toISOString() ?? null, subject: email.subject, body_text: email.body ? withoutUnsubscribeFooter(email.body) : null,
  }));
}

/** The approved signature: the profile's own, else a plain team line. Written into Body_Text and sent as it is. */
export function v2Signature(profile: RecordProfile | null, organizationName: string) {
  const own = profile?.communication.signature.trim();
  if (own) return own;
  const brand = profile?.company.name.trim() || organizationName;
  const site = profile?.company.website.trim().replace(/^https?:\/\//, "").replace(/\/$/, "");
  return [`Team ${brand}`, site].filter(Boolean).join("\n");
}

export function buildV2Record(input: V2RecordInput): V2Record {
  const { campaign, ...rest } = input;
  const ctx = campaign.context;
  const profile = rest.profile;
  const brand = profile?.company.name.trim() || rest.organizationName;
  const name = rest.person.fullName?.trim() || [rest.person.firstName, rest.person.lastName].filter(Boolean).join(" ").trim() || rest.person.email || "";
  const live = rest.mode === "live";
  const brief = campaign.brief;
  const briefText = [
    brief.objective && `Objective: ${brief.objective}`, brief.audience && `Audience: ${brief.audience}`,
    brief.positioning && `Positioning: ${brief.positioning}`, brief.claims && `Claims allowed: ${brief.claims}`,
  ].filter(Boolean).join("\n") || null;
  const offers = [...new Set([ctx.primaryOffering, ...(profile?.services ?? []).map((service) => service.name)].filter(Boolean))];

  return {
    identity: {
      workspace_id: rest.organizationId, campaign_id: campaign.id, enrollment_id: rest.lead.id, person_id: rest.lead.personId,
      client_name: name, designation: rest.person.title?.trim() || null, company_name: rest.company?.name?.trim() || "",
    },
    context: { now: rest.now.toISOString(), mode: rest.mode, fixture: false, timezone: ctx.timezone },
    person: { first_name: rest.person.firstName?.trim() || null, email: rest.person.email, email_verified: rest.emailVerified, role_verified: false },
    account: { domain: rest.company?.domain ?? null, website: rest.company?.domain ? `https://${rest.company.domain}` : null, tier: null },
    campaign: {
      campaign_type: CAMPAIGN_TYPE_LABEL[ctx.campaignType], campaign_name: campaign.name,
      event_name: ctx.campaignType === "event" ? ctx.eventName : null, occasion_name: ctx.campaignType === "occasion" ? ctx.occasionName : null,
      objective: ctx.objective || brief.objective || null, offering: ctx.primaryOffering || null, brief: briefText,
      additional_instructions: [ctx.additionalInstructions, brief.instructions].map((value) => value.trim()).filter(Boolean).join("\n") || null,
      language: profile?.communication.language.trim() || "English", tone: profile?.communication.tone.trim() || null,
      approved: campaign.approved, approval_mode: campaign.mode === "automatic" ? "auto" : "manual", timezone: ctx.timezone,
      event_start: ctx.eventStart, event_end: ctx.eventEnd ?? ctx.eventStart, event_location: ctx.eventLocation,
      participation_confirmed: ctx.participation.confirmed, stall_number: ctx.participation.confirmed ? ctx.participation.details : null,
      occasion_date: ctx.occasionDate,
      followup_days: ctx.schedule.kind === "corporate" ? ctx.schedule.days.slice(1) : undefined,
      min_gap_hours: ctx.minGapHours, experiment: null,
    },
    company_knowledge: {
      brand_name: brand, website: profile?.company.website.trim() || null, approved_offers: offers,
      approved_claims: profile ? lines(profile.company.proof, profile.sales.valuePropositions, profile.sales.differentiation) : [],
      approved_prices: [], approved_signature: v2Signature(profile, rest.organizationName), required_footer: V2_REQUIRED_FOOTER,
      sender_verified: rest.senderVerified,
    },
    evidence: v2Evidence(rest.facts, rest.factsVerified),
    assets: [],
    research: rest.research ?? null,
    history: v2History(rest.history),
    state: {
      record_version: campaign.revision, campaign_status: campaign.status, email_allowed: live,
      suppression_checked: true, person_suppressed: false, address_blocked: false,
      first_eligible: live && rest.stage === 0, followup_eligible: live && rest.stage !== null && rest.stage > 0,
      unprocessed_inbound: false, other_active_thread: false, pending_send: rest.pendingSend, meeting_status: "none",
      sequence: rest.stage, due_at: rest.dueAt?.toISOString() ?? null, min_gap_satisfied: rest.minGapSatisfied,
    },
    inbound: null,
    calendar: null,
  };
}

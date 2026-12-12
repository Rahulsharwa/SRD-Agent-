/**
 * The suppression rules (docs/baserow-cloud/plan.md §5.1). Pure and
 * client-safe; the service (service.ts) applies them.
 *
 * Scope is decided by the event, never widened by syncing:
 *  - a hard bounce, or the provider saying it will not deliver to an address,
 *    blocks that address only;
 *  - an unsubscribe (link or reply), a spam complaint, and every Do Not
 *    Contact (CRM, calls, a Leads tick in Baserow) are the whole person: Do
 *    Not Contact on every channel, plus their address blocked;
 *  - a person in AgentSDR (UI, API, MCP) chooses.
 */

export type SuppressionScope = "person" | "address";

export type SuppressionEvent =
  | "hard_bounce"
  | "provider_suppressed"
  | "unsubscribe"
  | "complaint"
  | "do_not_contact"
  | "manual_address"
  | "manual_person";

export const SUPPRESSION_EVENT_SCOPE: Record<SuppressionEvent, SuppressionScope> = {
  hard_bounce: "address",
  provider_suppressed: "address",
  unsubscribe: "person",
  complaint: "person",
  do_not_contact: "person",
  manual_address: "address",
  manual_person: "person",
};

export function scopeFor(event: SuppressionEvent): SuppressionScope {
  return SUPPRESSION_EVENT_SCOPE[event];
}

/** What the suppression list records as the reason, per event. */
export function listReasonFor(event: SuppressionEvent): "bounced" | "unsubscribed" | "complaint" | "manual" {
  switch (event) {
    case "hard_bounce": return "bounced";
    case "unsubscribe": return "unsubscribed";
    case "complaint": return "complaint";
    default: return "manual";
  }
}

/* --------------------------------------------------- Outreach Eligibility */

/** The read-only Outreach Eligibility of a lead (plan §5.1), as Baserow's Leads table shows it. */
export const ELIGIBILITY_LABEL = {
  eligible: "Eligible",
  person_suppressed: "Person suppressed",
  address_suppressed: "Address suppressed",
  invalid_email: "Invalid email",
  verification_required: "Verification required",
  temporarily_paused: "Temporarily paused",
} as const;

export type Eligibility = keyof typeof ELIGIBILITY_LABEL;

export type EligibilityFacts = {
  doNotContact: boolean;
  /** The lead's current email, or null. */
  email: string | null;
  /** The current email is on the suppression list. */
  addressSuppressed: boolean;
  /** Email verification says the address is bad (null = not verified). */
  verification: "valid" | "invalid" | "risky" | "unknown" | null;
  /** The organization requires a verified address before sending. */
  verificationRequired: boolean;
  /** Sending is paused for the organization (e.g. suppression freshness). */
  organizationPaused: boolean;
};

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** First match wins, most permanent first: a person block outranks an address block outranks data problems. */
export function eligibilityOf(facts: EligibilityFacts): Eligibility {
  if (facts.doNotContact) return "person_suppressed";
  if (facts.addressSuppressed) return "address_suppressed";
  if (!facts.email || !EMAIL.test(facts.email) || facts.verification === "invalid") return "invalid_email";
  if (facts.verificationRequired && facts.verification !== "valid") return "verification_required";
  if (facts.organizationPaused) return "temporarily_paused";
  return "eligible";
}

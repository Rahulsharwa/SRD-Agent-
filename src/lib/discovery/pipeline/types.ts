// Client-safe shapes of the lead pipeline (phases 2-5 of AI Keyword Discovery).

export const PIPELINE_PHASES = ["enrich", "verify", "research", "sync"] as const;
export type PipelinePhase = (typeof PIPELINE_PHASES)[number];
export type LeadStage = PipelinePhase | "done" | "stopped";
export type StepStatus = "pending" | "running" | "done" | "skipped" | "failed" | "invalid";

/** Why a lead left the pipeline before phase 5. */
export type StopReason = "no_match" | "no_email" | "invalid_email" | "enrich_failed" | "verify_failed" | "sync_failed" | "removed";

/** The SignalHire result, structured the way the campaign stores and shows it. */
export type Enrichment = {
  // Identity
  person_name: string;
  linkedin_url: string;
  location: string;
  headline: string;
  source_uid: string;
  // Current role
  job_title: string;
  company_name: string;
  company_website: string;
  company_linkedin: string;
  company_industry: string;
  company_size: string;
  current_job_start_date: string;
  // Contact
  email_1: string;
  email_2: string;
  mobile_1: string;
  mobile_2: string;
  total_emails: number;
  total_mobiles: number;
  // Research inputs
  professional_summary: string;
  key_expertise: string;
  last_experience: string;
  experience_history_json: ExperienceEntry[];
  education_history: string;
  research_hook: string;
  // Control
  contact_status: "contacts_found" | "email_only" | "phone_only" | "no_contacts";
  enriched_at: string;
  credits_left: number | null;

  // Added 21 Dec 2026 (the n8n SignalHire structuring): optional, because
  // leads enriched before then do not have them.
  experience_years?: number | null;
  company_staff_count?: string;
  current_job_location?: string;
  current_job_summary?: string;
  current_experience?: string;
  last_job_title?: string;
  last_company_name?: string;
  last_company_website?: string;
  last_company_linkedin?: string;
  last_company_industry?: string;
  last_job_location?: string;
  last_job_start_date?: string;
  last_job_end_date?: string;
  last_job_summary?: string;
  /** The whole summary; professional_summary stays the (capped) text research reads. */
  summary?: string;
  /** The first 60 words of the summary, or the headline. */
  short_summary?: string;
  all_skills?: string;
  total_positions?: number;
  current_positions?: number;
  previous_positions?: number;
  /** Every role, newest first, one block each (title, company, period, location, summary). */
  experience_history?: string;
  /** Ready to contact: exactly one current role and an email. Review: no or several current roles. */
  qualification_status?: QualificationStatus;
  data_source?: "SignalHire";
  source_status?: string;
  /** SignalHire's candidate as it answered, so any field can be derived again without spending a credit. */
  raw?: unknown;
};

export type QualificationStatus = "ready" | "review" | "missing_contact";

export type ExperienceEntry = {
  title: string; company: string; started: string; ended: string; current: boolean;
  industry?: string; location?: string; summary?: string; company_website?: string; company_linkedin?: string; company_size?: string;
};

/** One EmailVerify answer, kept as the provider gave it. */
export type EmailCheck = { email: string; status: string; subStatus: string; checkedAt: string };

/** Per-phase switches, stored in the campaign's keyword config. Default: all on. */
export type PipelineSwitches = Record<PipelinePhase, boolean>;
export const DEFAULT_SWITCHES: PipelineSwitches = { enrich: true, verify: true, research: true, sync: true };

export function pipelineSwitches(value: unknown): PipelineSwitches {
  const given = value && typeof value === "object" ? value as Partial<Record<PipelinePhase, unknown>> : {};
  return Object.fromEntries(PIPELINE_PHASES.map((phase) => [phase, given[phase] !== false])) as PipelineSwitches;
}

export const STOP_REASON_LABEL: Record<StopReason, string> = {
  no_match: "Not found on SignalHire",
  no_email: "No email found",
  invalid_email: "Invalid email",
  enrich_failed: "Enrichment failed",
  verify_failed: "Verification failed",
  sync_failed: "Sync failed",
  removed: "Removed",
};

/** What the campaign page shows of phases 2-5. */
export type PipelineView = {
  paused: boolean;
  note: string | null;
  switches: PipelineSwitches;
  creditsLeft: number | null;
  total: number;
  phases: {
    enrich: { waiting: number; done: number; noMatch: number; noEmail: number; failed: number };
    verify: { waiting: number; valid: number; invalid: number; failed: number };
    research: { waiting: number; done: number; failed: number };
    sync: { waiting: number; done: number; failed: number };
  };
  active: { id: string; name: string; stage: LeadStage } | null;
  leads: PipelineLead[];
  stuckUnqueued: number;
};

export type PipelineLead = {
  id: string;
  personId: string;
  name: string;
  linkedinUrl: string;
  stage: LeadStage;
  stopReason: StopReason | null;
  enrichStatus: StepStatus;
  verifyStatus: StepStatus;
  researchStatus: StepStatus;
  syncStatus: StepStatus;
  jobTitle: string;
  company: string;
  location: string;
  email1: string;
  email2: string;
  mobile1: string;
  totalEmails: number;
  totalMobiles: number;
  contactStatus: Enrichment["contact_status"] | null;
  researchHook: string;
  emailChecks: EmailCheck[];
  outreachEmail: string | null;
  researchSummary: string | null;
  icpFit: string | null;
  temperature: string | null;
  crmRecordId: string | null;
  baserowRowId: number | null;
  lastError: string | null;
  updatedAt: string;
};

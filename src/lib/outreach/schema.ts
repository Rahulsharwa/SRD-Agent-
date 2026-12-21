import type { CampaignIntelligence, PersonalizedDraft } from "./intelligence/types";
import type { CampaignScheduling } from "@/lib/scheduling/policy";
import type { CampaignPriority } from "@/lib/campaigns/priority";
import {
  pgTable,
  uuid,
  text,
  integer,
  jsonb,
  timestamp,
  uniqueIndex,
  index,
  check,
  primaryKey,
  bigint,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { people } from "@/lib/leads/schema";
import { organizations } from "@/lib/auth/schema";

export type MailboxStatus = "connecting" | "connected" | "failed" | "disabled";

export type WorkingDay = { enabled: boolean; from: string; to: string }; // from/to as "HH:mm" 24h

export type WorkingHours = {
  timezone: string;
  days: {
    monday: WorkingDay;
    tuesday: WorkingDay;
    wednesday: WorkingDay;
    thursday: WorkingDay;
    friday: WorkingDay;
    saturday: WorkingDay;
    sunday: WorkingDay;
  };
};

/** Mon–Fri 9am–6pm IST, weekends off — a sane default so a mailbox sends immediately after connecting without extra setup. */
export const DEFAULT_WORKING_HOURS: WorkingHours = {
  timezone: "Asia/Kolkata",
  days: {
    monday: { enabled: true, from: "09:00", to: "18:00" },
    tuesday: { enabled: true, from: "09:00", to: "18:00" },
    wednesday: { enabled: true, from: "09:00", to: "18:00" },
    thursday: { enabled: true, from: "09:00", to: "18:00" },
    friday: { enabled: true, from: "09:00", to: "18:00" },
    saturday: { enabled: false, from: "09:00", to: "18:00" },
    sunday: { enabled: false, from: "09:00", to: "18:00" },
  },
};

/**
 * A sending inbox connected via our Google service account's domain-wide
 * delegation — connecting a mailbox is just naming an email address the
 * service account is authorized to impersonate (no per-mailbox OAuth/password).
 */
export const mailboxes = pgTable("outreach_mailboxes", {
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  emailAddress: text("email_address").notNull().unique(),
  provider: text("provider").notNull().default("gmail").$type<"gmail" | "emailit">(),
  displayName: text("display_name"),
  status: text("status").notNull().default("connecting").$type<MailboxStatus>(),
  lastError: text("last_error"),
  lastTestedAt: timestamp("last_tested_at", { withTimezone: true }),
  /** Gmail History API cursor — set once the first successful sync/watch runs. */
  lastHistoryId: text("last_history_id"),
  dailySendLimit: integer("daily_send_limit").notNull().default(30),
  todayEmailsSent: integer("today_emails_sent").notNull().default(0),
  sendCounterResetAt: timestamp("send_counter_reset_at", { withTimezone: true }),
  nextEmailTime: timestamp("next_email_time", { withTimezone: true }),
  signatureHtml: text("signature_html"),
  /** Per-day send window + timezone — the scheduler won't send outside this window. Defaults to Mon-Fri 9-6 ET. */
  workingHours: jsonb("working_hours").$type<WorkingHours>().notNull().default(DEFAULT_WORKING_HOURS),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
},
  (t) => [index("outreach_mailboxes_organization_idx").on(t.organizationId)],
);

export type SuppressionReason = "unsubscribed" | "bounced" | "manual" | "complaint";

/** Emails that must never receive outreach sends — checked before every send. */
export const suppressionList = pgTable("outreach_suppression_list", {
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull(),
  reason: text("reason").notNull().$type<SuppressionReason>(),
  note: text("note"),
  /** 'address': this address only (bounce, a Suppressions row); 'person': part of the person's Do Not Contact, removed when it is cleared. */
  scope: text("scope").notNull().default("address").$type<"address" | "person">(),
  personId: uuid("person_id"),
  /** Where the block came from (unsubscribe_link, bounce, complaint, crm, call, api, …). */
  source: text("source"),
  /** Bumped by a trigger on every change; the Baserow sync's ordering (scripts/create-baserow-sync-tables.ts). */
  version: bigint("version", { mode: "number" }).notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
},
  (t) => [
    index("outreach_suppression_list_organization_idx").on(t.organizationId),
    uniqueIndex("outreach_suppression_org_email_uq").on(t.organizationId, t.email),
  ],
);

export type CampaignStatus = "draft" | "active" | "paused" | "completed";

/** One step of an authored sequence, e.g. "initial" or "follow-up 2, 3 days later". */
export type SequenceStep = {
  stepNumber: number;
  subject: string;
  body: string;
  /** Days after the previous step before this one sends. 0 for the initial step. */
  waitDays: number;
};

/**
 * No mailboxId here: mailbox assignment is per-lead (see outreachLeads),
 * not per-campaign, so multiple active campaigns can share the same pool of
 * connected mailboxes without starving each other (matches AgentSDR-app's
 * make-mailbox-queue-for-team.ts model). `mailboxIds` only narrows that pool:
 * null means every connected mailbox, a list means a new lead is only ever
 * given one of those (src/lib/outreach/campaignMailboxes.ts).
 */
export const outreachCampaigns = pgTable("outreach_campaigns", {
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  status: text("status").notNull().default("draft").$type<CampaignStatus>(),
  emailitMailboxId: uuid("emailit_mailbox_id").references(() => mailboxes.id, { onDelete: "restrict" }),
  emailitApproval: text("emailit_approval"),
  intelligence: jsonb("intelligence").$type<CampaignIntelligence>(),
  scheduling: jsonb("scheduling").$type<CampaignScheduling>(),
  sequence: jsonb("sequence").notNull().default([]).$type<SequenceStep[]>(),
  /** The mailboxes this campaign may send from; null = all connected (scripts/add-campaign-mailboxes.ts). */
  mailboxIds: uuid("mailbox_ids").array(),
  /** Which campaign a mailbox works first (src/lib/campaigns/priority.ts; scripts/add-campaign-priority.ts). */
  priority: text("priority").notNull().default("medium").$type<CampaignPriority>(),
  /** Bumped by a trigger on every change; the Baserow sync's ordering (scripts/create-baserow-sync-tables.ts). */
  version: bigint("version", { mode: "number" }).notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
},
  (t) => [
    index("outreach_campaigns_organization_idx").on(t.organizationId),
    check("outreach_campaigns_priority_chk", sql`${t.priority} IN ('urgent', 'high', 'medium', 'low')`),
  ],
);

/**
 * A lead whose emails go out as replies on an existing Gmail thread of its
 * mailbox (a referral continuing the referrer's thread): every step uses this
 * thread id and subject, replying to the newest message on it.
 */
export type OutreachLeadReplyThread = {
  /** Gmail's thread id, in the lead's (pinned) mailbox. */
  threadId: string;
  /** The RFC Message-ID the first step replies to; later steps reply to our previous send. */
  inReplyTo: string | null;
  /** The thread's Message-ID chain, oldest first. */
  references: string[];
  /** "Re: …" of the thread. */
  subject: string;
};

export type OutreachLeadStatus =
  | "pending"
  | "initial_sent"
  | "in_follow_up"
  | "reply_processing"
  | "sequence_completed"
  | "reply_received"
  | "bounced"
  | "suppressed"
  /** A step could not be sent after MAX_SEND_ATTEMPTS, or its delivery could not be confirmed (sendErrors.ts). */
  | "failed";

/**
 * A CSV-imported lead assigned to a campaign's sequence. mailboxId is
 * assigned round-robin across connected mailboxes with spare capacity when
 * the lead's first email actually sends (not at import time) — this is what
 * lets several active campaigns share one mailbox pool. A pending lead that
 * already has one is pinned to it (a referral keeps the referrer's sender).
 */
export const outreachLeads = pgTable("outreach_leads", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Canonical recipient. Populated for every row before this code is deployed. */
  personId: uuid("person_id").notNull().references(() => people.id, { onDelete: "restrict" }),
  campaignId: uuid("campaign_id")
    .notNull()
    .references(() => outreachCampaigns.id, { onDelete: "cascade" }),
  mailboxId: uuid("mailbox_id").references(() => mailboxes.id),
  /** @deprecated Legacy pre-migration snapshot. New sends resolve through personId. */
  emailitConsent: jsonb("emailit_consent").$type<{ email: string; evidence: string; recordedAt: string; actorId: string }>(),
  emailitRoute: uuid("emailit_route"),
  emailitReplyCategory: text("emailit_reply_category"),
  email: text("email"),
  firstName: text("first_name"),
  lastName: text("last_name"),
  company: text("company"),
  /** Extra per-lead fields beyond the standard ones — any CSV column not recognized as email/name/company, keyed by its lowercased header. Usable in a sequence as {{columnHeader}}. */
  customFields: jsonb("custom_fields").$type<Record<string, string>>().default({}),
  personalizedDrafts: jsonb("personalized_drafts").$type<PersonalizedDraft[]>(),
  /** Why the next AI step is held (scripts/add-outreach-email-drafts.ts); null when not held. */
  holdReason: text("hold_reason").$type<OutreachHoldReason>(),
  sequenceStatus: text("sequence_status").notNull().default("pending").$type<OutreachLeadStatus>(),
  currentStep: integer("current_step").notNull().default(0),
  /** The approved strategy revision this enrollment runs on (docs/baserow-cloud/plan.md §3.4; scripts/create-campaign-revisions.ts). */
  campaignRevision: integer("campaign_revision"),
  nextSendAt: timestamp("next_send_at", { withTimezone: true }),
  /** Every step replies on this thread of the lead's mailbox (scripts/add-outreach-lead-reply-thread.ts). */
  replyThread: jsonb("reply_thread").$type<OutreachLeadReplyThread>(),
  /** Copied on every step (a referral's referrer). */
  ccEmails: text("cc_emails").array(),
  /** Blind-copied on every step (a referral's referrer, when they should not show). */
  bccEmails: text("bcc_emails").array(),
  /** Bumped by a trigger on every change; the Baserow sync's ordering (scripts/create-baserow-sync-tables.ts). */
  version: bigint("version", { mode: "number" }).notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
}, (t) => [uniqueIndex("outreach_leads_person_campaign_uq").on(t.personId, t.campaignId), uniqueIndex("outreach_leads_emailit_route_uq").on(t.emailitRoute)]);

/**
 * The Postgres equivalent of AgentSDR-app's per-mailbox Redis send queue.
 * buildMailboxQueues() (run once daily) fills this with the leads due to
 * send today, in priority order; the tick handler pops the lowest-position
 * row for each mailbox and deletes it after a successful send.
 */
export const outreachMailboxQueue = pgTable("outreach_mailbox_queue", {
  id: uuid("id").primaryKey().defaultRandom(),
  mailboxId: uuid("mailbox_id")
    .notNull()
    .references(() => mailboxes.id, { onDelete: "cascade" }),
  leadId: uuid("lead_id")
    .notNull()
    .references(() => outreachLeads.id, { onDelete: "cascade" }),
  position: integer("position").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
}, (t) => [uniqueIndex("outreach_mailbox_queue_lead_uq").on(t.leadId)]);

/**
 * `uncertain`: the provider may have it (timeout mid-send); never re-sent blind.
 * `manual_review`: it could not be confirmed either way; a person decides
 * (scripts/create-send-attempts.ts, src/lib/outreach/sendAttempts.ts).
 */
export type OutreachEmailStatus = "scheduled" | "sent" | "failed" | "uncertain" | "manual_review";

/** One scheduled/sent step for a lead — mirrors AgentSDR-app's `email` table, scoped down. */
export const outreachEmails = pgTable("outreach_emails", {
  id: uuid("id").primaryKey().defaultRandom(),
  leadId: uuid("lead_id")
    .notNull()
    .references(() => outreachLeads.id, { onDelete: "cascade" }),
  mailboxId: uuid("mailbox_id").references(() => mailboxes.id),
  stepNumber: integer("step_number").notNull(),
  subject: text("subject"),
  body: text("body"),
  status: text("status").notNull().default("scheduled").$type<OutreachEmailStatus>(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  gmailMessageId: text("gmail_message_id"),
  emailitMessageId: text("emailit_message_id"),
  emailitStatus: text("emailit_status"),
  emailitOpenedAt: timestamp("emailit_opened_at", { withTimezone: true }),
  emailitClickedAt: timestamp("emailit_clicked_at", { withTimezone: true }),
  bodyHtml: text("body_html"),
  messageId: text("message_id"),
  threadId: text("thread_id"),
  inReplyTo: text("in_reply_to"),
  references: text("references").array(),
  error: text("error"),
  /**
   * Times this step was tried (scripts/add-outreach-email-attempts.ts). A
   * `failed` row of a lead still on that step is tried again while below
   * MAX_SEND_ATTEMPTS (sendErrors.ts); a mailbox-side refusal does not count.
   */
  attempts: integer("attempts").notNull().default(1),
  /** The strategy revision and draft this send was built from (scripts/create-campaign-revisions.ts). */
  strategyRevision: integer("strategy_revision"),
  draftId: uuid("draft_id"),
  /** The frozen payload (scripts/create-send-attempts.ts): who it went to and the hash of exactly what was sent. */
  recipient: text("recipient"),
  payloadHash: text("payload_hash"),
  /** Bumped each time the claim is (re)taken; finishing a send checks it (fencing). */
  leaseVersion: bigint("lease_version", { mode: "number" }).notNull().default(0),
  /** When this attempt was claimed; the reconciler settles a `scheduled` row left behind. */
  /** Bumped by a trigger on every change; the Baserow sync's ordering (scripts/create-baserow-sync-tables.ts). */
  version: bigint("version", { mode: "number" }).notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
}, (t) => [uniqueIndex("outreach_emails_lead_step_uq").on(t.leadId, t.stepNumber)]);

/**
 * `preview_only`: a V2 draft generated while send prerequisites are missing
 * (db/migrations/v2-agent-output.sql). Never queued; it needs re-validation
 * and approval once the prerequisites are met.
 */
export type OutreachDraftStatus = "generating" | "ready" | "approved" | "needs_review" | "failed" | "superseded" | "sent" | "preview_only";
/** Why an AI campaign lead is not sending its next step (ADR-005); null when nothing holds it. */
export type OutreachHoldReason = "not_eligible" | "agents_not_ready" | "awaiting_approval" | "generation_failed" | "needs_review"
  // V2 campaigns (send path holds; the stage is never sent in a catch-up burst).
  | "schedule_missed" | "date_missing" | "research_pending" | "preview_only";

/**
 * One personalized subject and body for a lead and sequence step
 * (db/migrations/outreach-email-drafts.sql). At most one live draft
 * (ready / approved / needs_review) and one generation in flight per lead and
 * step; failed and replaced versions are kept as history. A draft is valid
 * only for its strategy revision and cache key (strategy, evidence, prompt,
 * profile and model), so a change to any of them retires its approval.
 */
export const outreachEmailDrafts = pgTable("outreach_email_drafts", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey(),
  campaignId: uuid("campaign_id").notNull().references(() => outreachCampaigns.id, { onDelete: "cascade" }),
  leadId: uuid("lead_id").notNull().references(() => outreachLeads.id, { onDelete: "cascade" }),
  step: integer("step").notNull(),
  strategyRevision: integer("strategy_revision").notNull(),
  cacheKey: text("cache_key").notNull(),
  status: text("status").notNull().$type<OutreachDraftStatus>(),
  subject: text("subject"),
  body: text("body"),
  evidence: jsonb("evidence").notNull().default([]).$type<string[]>(),
  agent: text("agent").$type<"outreach" | "followUp" | "v2Research" | "v2Sequence" | "v2FirstTouch" | "v2FollowUp">(),
  agentPromptVersion: integer("agent_prompt_version"),
  taskPromptVersion: integer("task_prompt_version"),
  profileVersion: integer("profile_version"),
  model: text("model"),
  executionId: uuid("execution_id"),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
  generatedAt: timestamp("generated_at", { withTimezone: true }),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  approvedBy: uuid("approved_by"),
  editedBy: uuid("edited_by"),
  sentEmailId: uuid("sent_email_id"),
  /**
   * The validated V2 agent output (scripts/add-draft-agent-output.ts): the
   * research plan on the step-0 row, the sales intelligence and technique
   * audit on email drafts. Body_HTML is reduced to a hash; the email body is
   * `body` (plain text) and HTML is rendered at send. Null for legacy drafts.
   */
  agentOutput: jsonb("agent_output").$type<Record<string, unknown>>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("outreach_email_drafts_live_uq").on(t.leadId, t.step).where(sql`status IN ('ready','approved','needs_review')`),
  uniqueIndex("outreach_email_drafts_generating_uq").on(t.leadId, t.step).where(sql`status = 'generating'`),
  index("outreach_email_drafts_campaign_idx").on(t.organizationId, t.campaignId, t.step, t.status),
  index("outreach_email_drafts_due_idx").on(t.organizationId, t.status, t.nextAttemptAt),
]);

export type GenerationJobStatus = "queued" | "running" | "cancelling" | "cancelled" | "completed" | "failed";
export type GenerationItemStatus = "pending" | "running" | "done" | "review" | "failed" | "skipped";

/**
 * Server-side bulk work for a campaign (ADR-006 §8): writing personalized
 * emails, or researching its leads. Run by the in-process worker
 * (intelligence/jobs.ts); one unfinished job of each kind per campaign.
 */
export const outreachGenerationJobs = pgTable("outreach_generation_jobs", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  campaignId: uuid("campaign_id").notNull().references(() => outreachCampaigns.id, { onDelete: "cascade" }),
  kind: text("kind").notNull().$type<"generate" | "research" | "preview">(),
  status: text("status").notNull().$type<GenerationJobStatus>(),
  steps: integer("steps").array().notNull(),
  concurrency: integer("concurrency").notNull().default(3),
  total: integer("total").notNull().default(0),
  createdBy: uuid("created_by"),
  organizationName: text("organization_name").notNull().default(""),
  lastError: text("last_error"),
  heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("outreach_generation_jobs_active_uq").on(t.campaignId, t.kind).where(sql`status IN ('queued','running','cancelling')`),
  index("outreach_generation_jobs_campaign_idx").on(t.organizationId, t.campaignId, t.createdAt),
]);

/** One lead and step of a job (step 0: a research item). */
export const outreachGenerationJobItems = pgTable("outreach_generation_job_items", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  jobId: uuid("job_id").notNull().references(() => outreachGenerationJobs.id, { onDelete: "cascade" }),
  leadId: uuid("lead_id").notNull().references(() => outreachLeads.id, { onDelete: "cascade" }),
  step: integer("step").notNull(),
  status: text("status").notNull().default("pending").$type<GenerationItemStatus>(),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  lastError: text("last_error"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.jobId, t.leadId, t.step] }),
  index("outreach_generation_job_items_due_idx").on(t.jobId, t.status, t.nextAttemptAt),
  index("outreach_generation_job_items_org_idx").on(t.organizationId, t.jobId),
]);

/**
 * One approved strategy revision of an AI campaign (docs/baserow-cloud/plan.md
 * §3.4; scripts/create-campaign-revisions.ts). Append-only: a trigger refuses
 * UPDATE. outreach_leads.campaign_revision names the one an enrollment runs on.
 */
export const outreachCampaignRevisions = pgTable("outreach_campaign_revisions", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  campaignId: uuid("campaign_id").notNull().references(() => outreachCampaigns.id, { onDelete: "cascade" }),
  revision: integer("revision").notNull(),
  mode: text("mode").notNull().$type<CampaignIntelligence["mode"]>(),
  brief: jsonb("brief").notNull().$type<CampaignIntelligence["brief"]>(),
  steps: jsonb("steps").notNull().$type<CampaignIntelligence["steps"]>(),
  campaignSnapshot: jsonb("campaign_snapshot").notNull().default({}).$type<Record<string, unknown>>(),
  audience: jsonb("audience").notNull().default({}).$type<Record<string, unknown>>(),
  promptVersions: jsonb("prompt_versions").notNull().default({}).$type<Record<string, number | null>>(),
  approvedBy: text("approved_by"),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  source: text("source").notNull().default("approval").$type<"approval" | "backfill">(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("outreach_campaign_revisions_org_campaign_revision_uq").on(t.organizationId, t.campaignId, t.revision),
]);

/**
 * One provider call of a campaign email, written BEFORE the call
 * (docs/baserow-cloud/plan.md §3.5; scripts/create-send-attempts.ts).
 */
export const outreachSendAttempts = pgTable("outreach_send_attempts", {
  organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  id: uuid("id").primaryKey().defaultRandom(),
  emailId: uuid("email_id").notNull().references(() => outreachEmails.id, { onDelete: "cascade" }),
  attempt: integer("attempt").notNull(),
  kind: text("kind").notNull().default("send").$type<"send" | "replay">(),
  worker: text("worker").notNull(),
  leaseVersion: bigint("lease_version", { mode: "number" }).notNull(),
  provider: text("provider").notNull().$type<"gmail" | "emailit">(),
  providerAccountId: text("provider_account_id").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  payloadHash: text("payload_hash").notNull(),
  recipient: text("recipient").notNull(),
  firstAttemptAt: timestamp("first_attempt_at", { withTimezone: true }).notNull(),
  safeRetryUntil: timestamp("safe_retry_until", { withTimezone: true }).notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  providerStatus: text("provider_status"),
  providerMessageId: text("provider_message_id"),
  error: text("error"),
  outcome: text("outcome").$type<"accepted" | "rejected" | "uncertain">(),
}, (t) => [
  uniqueIndex("outreach_send_attempts_org_email_attempt_uq").on(t.organizationId, t.emailId, t.attempt),
  index("outreach_send_attempts_org_started_idx").on(t.organizationId, t.startedAt),
]);

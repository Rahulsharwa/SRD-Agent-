import { createHash } from "node:crypto";
import { hostname } from "node:os";

/**
 * Send safety (docs/baserow-cloud/plan.md §3.5, §6), the pure half.
 *
 * Every provider call of a campaign email is an `outreach_send_attempts` row
 * written before the call. A call that may have reached the provider (timeout,
 * dropped connection) leaves the email `uncertain`; it is then settled by:
 *
 *  1. a provider record carrying our send id (webhook or history search) →
 *     accepted;
 *  2. otherwise, inside the safe retry window, if the send is still permitted
 *     and the same provider account (mailbox and key) is in use → replay the
 *     frozen payload with the same idempotency key (Emailit only: Gmail has no
 *     idempotency key, so its Sent folder decides);
 *  3. otherwise → `manual_review`: a person decides. Never resent blind.
 */

/** Emailit keeps an idempotency key for 24 h; stop replaying an hour before that. */
export const SAFE_RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

/** What uniquely identifies the bytes a send carries. Order-independent JSON, SHA-256. */
export type SendPayload = {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  html?: string | null;
  inReplyTo?: string | null;
  references?: string[] | null;
  threadId?: string | null;
};

export function payloadHash(payload: SendPayload): string {
  const canonical = {
    from: payload.from.trim().toLowerCase(),
    to: payload.to.map((value) => value.trim().toLowerCase()),
    cc: (payload.cc ?? []).map((value) => value.trim().toLowerCase()),
    bcc: (payload.bcc ?? []).map((value) => value.trim().toLowerCase()),
    subject: payload.subject,
    text: payload.text,
    html: payload.html ?? null,
    inReplyTo: payload.inReplyTo ?? null,
    references: payload.references ?? [],
    threadId: payload.threadId ?? null,
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * The provider account a send went through: the mailbox, and for Emailit a
 * fingerprint of the key (never the key). A replay must match it exactly.
 */
export function providerAccountId(provider: "gmail" | "emailit", mailboxId: string, apiKey?: string | null): string {
  if (provider === "gmail" || !apiKey) return mailboxId;
  return `${mailboxId}:${createHash("sha256").update(apiKey).digest("hex").slice(0, 16)}`;
}

export function safeRetryUntil(firstAttemptAt: Date): Date {
  return new Date(firstAttemptAt.getTime() + SAFE_RETRY_WINDOW_MS);
}

/** This process, for the attempt's `worker` column. */
export function workerId(): string {
  return `${hostname()}:${process.pid}`.slice(0, 200);
}

export type UncertainFacts = {
  /** A provider record carrying our send id was found. */
  match: boolean;
  /** The provider's history could be searched (a full-access key). */
  searched: boolean;
  now: Date;
  safeRetryUntil: Date;
  /** Enrollment still on this step, campaign active, not suppressed or Do Not Contact, consent current. */
  permitted: boolean;
  /** The mailbox and key are the ones the original attempt used, and the frozen payload is intact. */
  sameAccount: boolean;
  /** The provider honours an idempotency key (Emailit yes, Gmail no). */
  idempotent: boolean;
};

export type UncertainDecision = "accept" | "replay" | "wait" | "manual_review";

/** The §6 flowchart. */
export function uncertainDecision(facts: UncertainFacts): UncertainDecision {
  if (facts.match) return "accept";
  const inWindow = facts.now.getTime() < facts.safeRetryUntil.getTime();
  if (inWindow && facts.idempotent && facts.permitted && facts.sameAccount) return "replay";
  // Without a history search, a webhook may still settle it while the window lasts.
  if (inWindow && !facts.searched) return "wait";
  return "manual_review";
}

/** Statuses that hold a (lead, step) claim: nothing else may be sent for it. */
export const UNSETTLED_EMAIL_STATUSES = ["scheduled", "uncertain", "manual_review"] as const;

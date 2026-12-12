import "server-only";

import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { outreachEmails, outreachSendAttempts } from "./schema";
import { payloadHash, safeRetryUntil, UNSETTLED_EMAIL_STATUSES, workerId, type SendPayload } from "./sendAttempts";

export class SendFencedError extends Error {
  constructor() {
    super("The send claim was taken over by another worker.");
    this.name = "SendFencedError";
  }
}

/**
 * Writes the attempt BEFORE the provider call and freezes the payload on the
 * email (plan §3.5). Fenced: the email must still be unsettled under the lease
 * version this worker claimed it with, else nothing is written and the call
 * must not be made.
 */
export async function beginSendAttempt(input: {
  emailId: string;
  leaseVersion: number;
  provider: "gmail" | "emailit";
  providerAccountId: string;
  payload: SendPayload;
  kind?: "send" | "replay";
}) {
  const hash = payloadHash(input.payload);
  const recipient = input.payload.to[0]!.trim().toLowerCase();
  return db.transaction(async (tx) => {
    const [email] = await tx.update(outreachEmails).set({ payloadHash: hash, recipient })
      .where(and(eq(outreachEmails.id, input.emailId), eq(outreachEmails.leaseVersion, input.leaseVersion),
        inArray(outreachEmails.status, [...UNSETTLED_EMAIL_STATUSES])))
      .returning({ id: outreachEmails.id });
    if (!email) throw new SendFencedError();
    const [previous] = await tx.select({
      attempt: sql<number>`coalesce(max(${outreachSendAttempts.attempt}), 0)::int`,
      first: sql<Date | null>`min(${outreachSendAttempts.firstAttemptAt})`,
    }).from(outreachSendAttempts).where(and(inOrg(outreachSendAttempts), eq(outreachSendAttempts.emailId, input.emailId)));
    const now = new Date();
    // The retry window runs from the first call of THIS lease: a claim retaken after a certain failure starts afresh.
    const first = input.kind === "replay" && previous?.first ? new Date(previous.first) : now;
    const [attempt] = await tx.insert(outreachSendAttempts).values({
      organizationId: currentOrganizationId(), emailId: input.emailId, attempt: (previous?.attempt ?? 0) + 1, kind: input.kind ?? "send",
      worker: workerId(), leaseVersion: input.leaseVersion, provider: input.provider, providerAccountId: input.providerAccountId,
      idempotencyKey: input.emailId, payloadHash: hash, recipient, firstAttemptAt: first, safeRetryUntil: safeRetryUntil(first), startedAt: now,
    }).returning();
    return attempt;
  });
}

export async function finishSendAttempt(attemptId: string, outcome: "accepted" | "rejected" | "uncertain",
  detail: { providerStatus?: string | null; providerMessageId?: string | null; error?: string | null } = {}) {
  await db.update(outreachSendAttempts).set({
    outcome, finishedAt: new Date(), providerStatus: detail.providerStatus ?? null, providerMessageId: detail.providerMessageId ?? null,
    error: detail.error ? detail.error.slice(0, 1000) : null,
  }).where(and(inOrg(outreachSendAttempts), eq(outreachSendAttempts.id, attemptId)));
}

/** The latest attempt of an email, for reconciliation. */
export async function latestSendAttempt(emailId: string) {
  const [row] = await db.select().from(outreachSendAttempts)
    .where(and(inOrg(outreachSendAttempts), eq(outreachSendAttempts.emailId, emailId)))
    .orderBy(sql`${outreachSendAttempts.attempt} desc`).limit(1);
  return row ?? null;
}

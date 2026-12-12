import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { tenantDeletionJobs } from "@/lib/offboarding/schema";
import { recoveryHeld } from "@/lib/recovery/hold.server";
import { maybeCurrentOrganizationId } from "@/lib/tenancy/scope";

/**
 * The last check before anything leaves AgentSDR for a person: an email, a
 * LinkedIn invitation or message, a WhatsApp message, a call, a social post.
 * Called inside each provider sender, so a path that skips its loop's pause
 * (a manual send, the API, MCP) is stopped too. Refuses while:
 *
 *  - a recovery hold is open (a restored database; docs/baserow-cloud/plan.md §8);
 *  - the organization in scope is being deleted (§3.9).
 *
 * It throws before any request is made, so the provider never sees the send.
 */
export type OutboundHoldReason = "recovery_hold" | "organization_deleting";

export class OutboundHeldError extends Error {
  readonly status = 409;
  constructor(readonly reason: OutboundHoldReason) {
    super(reason === "recovery_hold"
      ? "Sending is paused until the recovery run after a database restore has finished."
      : "This organization is being deleted; nothing is sent.");
    this.name = "OutboundHeldError";
  }
}

const TTL_MS = 10_000;
const deleting = new Map<string, { at: number; value: boolean }>();

/** Whether an organization has an open deletion job. Cached 10 s; a missing table reads as no. */
export async function isOrganizationBeingDeleted(organizationId: string, options: { force?: boolean } = {}): Promise<boolean> {
  const hit = deleting.get(organizationId);
  if (!options.force && hit && Date.now() - hit.at < TTL_MS) return hit.value;
  let value = false;
  try {
    const [job] = await db.select({ id: tenantDeletionJobs.id }).from(tenantDeletionJobs)
      .where(and(eq(tenantDeletionJobs.organizationId, organizationId), inArray(tenantDeletionJobs.status, ["requested", "running"]))).limit(1);
    value = Boolean(job);
  } catch (error) {
    const code = (error as { code?: string; cause?: { code?: string } })?.code ?? (error as { cause?: { code?: string } })?.cause?.code;
    if (code !== "42P01") throw error;
  }
  deleting.set(organizationId, { at: Date.now(), value });
  return value;
}

/** Forget a cached answer (after a deletion job is requested or cancelled in this process). */
export function forgetOrganizationDeletion(organizationId: string): void {
  deleting.delete(organizationId);
}

export async function outboundHoldReason(organizationId = maybeCurrentOrganizationId()): Promise<OutboundHoldReason | null> {
  if (await recoveryHeld()) return "recovery_hold";
  if (organizationId && await isOrganizationBeingDeleted(organizationId)) return "organization_deleting";
  return null;
}

export async function assertOutboundAllowed(organizationId?: string | null): Promise<void> {
  const reason = await outboundHoldReason(organizationId ?? maybeCurrentOrganizationId());
  if (reason) throw new OutboundHeldError(reason);
}

import { db } from "@/lib/db";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import { auditEvents } from "./schema";

type Executor = Pick<typeof db, "insert">;

export type AuditEntry = {
  actor: string | null;
  /** `<area>.<verb>`, e.g. `suppression.added`. */
  action: string;
  targetType: string;
  targetId?: string | null;
  /** Never a secret or a message body. */
  details?: Record<string, unknown>;
};

/** Appends one audit event in the caller's transaction (or on its own). */
export async function recordAudit(executor: Executor, entry: AuditEntry): Promise<void> {
  await executor.insert(auditEvents).values({
    organizationId: currentOrganizationId(),
    actor: entry.actor,
    action: entry.action,
    targetType: entry.targetType,
    targetId: entry.targetId ?? null,
    details: entry.details ?? {},
  });
}

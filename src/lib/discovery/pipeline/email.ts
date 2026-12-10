// Pure half of phase 3: which address a lead is contacted at.
import type { EmailCheck } from "./types";

/** EmailVerify statuses an address may be sent to, in order of preference. */
export const SENDABLE_STATUSES = ["valid", "role_based"] as const;

export type EmailChoice = { email: string | null; status: "valid" | "invalid" };

/**
 * The selection node of the n8n flow, ported as written:
 * the first address whose status is `valid`, else the first that is `role_based`
 * → { email, status: "valid" }. If none qualifies, the LAST checked address is
 * kept for the record → { email, status: "invalid" } (null when none was checked).
 */
export function selectOutreachEmail(items: Pick<EmailCheck, "email" | "status">[]): EmailChoice {
  let selectedEmail: string | null = null;
  let selectedStatus: EmailChoice["status"] = "invalid";
  for (const priority of SENDABLE_STATUSES) {
    for (const item of items) {
      if (item.email && item.status === priority) {
        selectedEmail = item.email;
        selectedStatus = "valid";
        break;
      }
    }
    if (selectedEmail) break;
  }
  if (!selectedEmail) {
    for (const item of items) if (item.email) selectedEmail = item.email;
  }
  return { email: selectedEmail, status: selectedStatus };
}

/** email_1 is checked first; email_2 only when email_1 is not sendable. */
export function nextEmailToCheck(candidates: string[], checks: Pick<EmailCheck, "email" | "status">[]): string | null {
  if (checks.some((check) => (SENDABLE_STATUSES as readonly string[]).includes(check.status))) return null;
  const done = new Set(checks.map((check) => check.email));
  return candidates.find((email) => email && !done.has(email)) ?? null;
}

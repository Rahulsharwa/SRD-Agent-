import { and, eq, sql } from "drizzle-orm";
import { recordAudit } from "@/lib/audit/events";
import { setPersonDoNotContactInTransaction } from "@/lib/crm/policies";
import type { CrmEventActor } from "@/lib/crm/events";
import { db } from "@/lib/db";
import { normalizeEmail } from "@/lib/leads/identity";
import { people } from "@/lib/leads/schema";
import { suppressionList } from "@/lib/outreach/schema";
import { organizationsMailing, suppressEmailOutreachInTransaction } from "@/lib/outreach/suppression";
import { inOrg, runInOrganization } from "@/lib/tenancy/scope";
import { listReasonFor, scopeFor, type SuppressionEvent, type SuppressionScope } from "./rules";

/**
 * The one suppression service (docs/baserow-cloud/plan.md §5.1). Every entry
 * point that stops outreach for an address or a person — unsubscribe links,
 * provider bounces and complaints, inbound unsubscribe requests, the UI, API
 * and MCP — calls `suppress`. The event decides the scope (rules.ts):
 *
 *  - person: Do Not Contact on every channel (crm/policies.ts: CRM sequences
 *    interrupted, drafts made stale; LinkedIn, WhatsApp and calls refuse Do
 *    Not Contact at send time), the person's address blocked with person
 *    scope, their live email enrollments stopped, an audit event. With no
 *    person for the address, the address alone is blocked.
 *  - address: the address on the suppression list, enrollments on it stopped,
 *    an audit event. Do Not Contact is not touched, so a new address can be
 *    mailed.
 *
 * Do Not Contact set elsewhere (CRM classification, calls) goes through
 * setPersonDoNotContactInTransaction, which does the same person-scope work.
 * Clearing: clearPersonDoNotContact (person) or unsuppressAddress (address),
 * both audited. Baserow is updated through the sync outbox from Phase 7.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type SuppressInput = {
  event: SuppressionEvent;
  email?: string | null;
  personId?: string | null;
  /** Human-readable reason, kept on the list and in the audit trail. */
  note: string;
  /** Where it came from: unsubscribe_link, emailit, reply_bridge, ui, api, mcp, … */
  source: string;
  actor: { type: CrmEventActor; ref?: string | null };
  /** Only for manual events: the person in AgentSDR chooses. */
  scope?: SuppressionScope;
};

export type SuppressResult = { scope: SuppressionScope; personId: string | null; email: string | null };

/** How the CRM's Do Not Contact records the origin. */
function policySource(input: SuppressInput): "human" | "integration" | "inbound_request" {
  if (input.event === "unsubscribe" || input.event === "complaint") return "inbound_request";
  return input.actor.type === "human" || input.actor.type === "authenticated_operator" ? "human" : "integration";
}

async function personIdForEmail(tx: Tx, email: string): Promise<string | null> {
  const [row] = await tx.select({ id: people.id }).from(people)
    .where(and(inOrg(people), sql`lower(${people.email}) = ${email}`)).limit(1);
  return row?.id ?? null;
}

export async function suppressInTransaction(tx: Tx, input: SuppressInput): Promise<SuppressResult> {
  const email = normalizeEmail(input.email);
  const scope = input.scope && (input.event === "manual_address" || input.event === "manual_person") ? input.scope : scopeFor(input.event);
  if (scope === "person") {
    const personId = input.personId ?? (email ? await personIdForEmail(tx, email) : null);
    if (personId) {
      await setPersonDoNotContactInTransaction(tx, {
        personId, reason: input.note, source: policySource(input), actorType: input.actor.type, actorRef: input.actor.ref ?? null,
        suppressionReason: listReasonFor(input.event), suppressionSource: input.source, alsoBlockEmail: email,
      });
      return { scope: "person", personId, email };
    }
  }
  if (!email) throw new Error("An address block needs a valid email address");
  await suppressEmailOutreachInTransaction(tx, email, listReasonFor(input.event), input.note,
    input.event === "hard_bounce" ? "bounced" : "suppressed", { scope: "address", source: input.source });
  await recordAudit(tx, {
    actor: input.actor.ref ?? input.actor.type, action: "suppression.address_added", targetType: "email", targetId: email,
    details: { event: input.event, source: input.source, note: input.note.slice(0, 300) },
  });
  return { scope: "address", personId: null, email };
}

export function suppress(input: SuppressInput): Promise<SuppressResult> {
  return db.transaction((tx) => suppressInTransaction(tx, input));
}

/**
 * Legacy unsubscribe tokens name no organization: the event is applied in
 * every organization that mailed the address. Returns those organizations.
 */
export async function suppressEverywhere(input: SuppressInput & { email: string }): Promise<string[]> {
  const organizationIds = await organizationsMailing(input.email);
  for (const organizationId of organizationIds) await runInOrganization(organizationId, () => suppress(input));
  return organizationIds;
}

export class SuppressionError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "SuppressionError";
  }
}

/**
 * Lifts an address block (admins only — the route checks). A block that is
 * part of a person's Do Not Contact is lifted by clearing Do Not Contact.
 */
export async function unsuppressAddress(emailInput: string, actor: string | null, note: string): Promise<void> {
  const email = normalizeEmail(emailInput);
  if (!email) throw new SuppressionError("Enter a valid email address.");
  await db.transaction(async (tx) => {
    const [row] = await tx.select({ scope: suppressionList.scope, reason: suppressionList.reason }).from(suppressionList)
      .where(and(inOrg(suppressionList), eq(suppressionList.email, email))).for("update");
    if (!row) throw new SuppressionError("That address is not suppressed.", 404);
    if (row.scope === "person") throw new SuppressionError("This address is blocked by the person's Do Not Contact. Clear Do Not Contact instead.", 409);
    await tx.delete(suppressionList).where(and(inOrg(suppressionList), eq(suppressionList.email, email)));
    await recordAudit(tx, {
      actor, action: "suppression.address_cleared", targetType: "email", targetId: email,
      details: { previousReason: row.reason, note: note.slice(0, 300) },
    });
  });
}

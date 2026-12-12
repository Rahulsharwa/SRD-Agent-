import "server-only";

import { and, eq, inArray, sql } from "drizzle-orm";
import { crmPersonContactPolicies } from "@/lib/crm/schema";
import { db } from "@/lib/db";
import { people } from "@/lib/leads/schema";
import { suppressionList } from "@/lib/outreach/schema";
import { inOrg } from "@/lib/tenancy/scope";
import { suppressionFreshness } from "./freshness.server";
import { eligibilityOf, type Eligibility } from "./rules";

export type PersonEligibility = { personId: string; eligibility: Eligibility };

/**
 * Outreach Eligibility for email (plan §5.1), computed by AgentSDR for each
 * person: Do Not Contact, address block, address validity, and whether the
 * organization's sending is paused. People of another organization are absent.
 */
export async function eligibilityFor(personIds: string[]): Promise<PersonEligibility[]> {
  const ids = [...new Set(personIds)].slice(0, 500);
  if (ids.length === 0) return [];
  const rows = await db.select({
    id: people.id,
    email: people.email,
    doNotContact: sql<boolean>`coalesce(${crmPersonContactPolicies.doNotContact}, false)`,
    addressSuppressed: sql<boolean>`${suppressionList.email} is not null`,
  }).from(people)
    .leftJoin(crmPersonContactPolicies, eq(crmPersonContactPolicies.personId, people.id))
    .leftJoin(suppressionList, and(eq(suppressionList.organizationId, people.organizationId), sql`${suppressionList.email} = lower(${people.email})`))
    .where(and(inOrg(people), inArray(people.id, ids)));
  const freshness = await suppressionFreshness();
  return rows.map((row) => ({
    personId: row.id,
    eligibility: eligibilityOf({
      doNotContact: row.doNotContact, email: row.email, addressSuppressed: row.addressSuppressed,
      // No per-person verification source exists yet.
      verification: null, verificationRequired: false, organizationPaused: freshness.pause,
    }),
  }));
}

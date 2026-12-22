import "server-only";
import { enrollmentConflicts, lockEnrollmentIdentities } from "@/lib/outreach/v2/enrollment.server";

import { requestSameDayQueueRefresh } from "@/lib/outreach/queueRefresh";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { crmPersonContactPolicies } from "@/lib/crm/schema";
import { outreachCampaigns, outreachLeads, suppressionList } from "@/lib/outreach/schema";
import { getPeopleByIds, withLeadTransaction } from "./records";
import { inOrg } from "@/lib/tenancy/scope";

export type AssignmentResult = {
  requested: number;
  /** People a V2 campaign refuses because of a sequence they are already in (v2/enrollment.server.ts). */
  skippedOtherCampaignType?: number;
  added: number;
  skippedMissingIdentity: number;
  skippedDuplicate: number;
  skippedSuppressed: number;
  syncPending?: number;
};

export async function addPeopleToEmailCampaign(campaignId: string, personIds: string[]): Promise<AssignmentResult> {
  const result = await addPeopleToEmailCampaignInTransaction(campaignId, personIds);
  // An Urgent/High campaign that is running starts these leads today.
  if (result.added > 0) await requestSameDayQueueRefresh([campaignId]);
  return result;
}

async function addPeopleToEmailCampaignInTransaction(campaignId: string, personIds: string[]): Promise<AssignmentResult> {
  const uniqueIds = [...new Set(personIds.map((id) => id.trim()).filter(Boolean))];
  return withLeadTransaction(async (tx) => {
    const [campaign] = await tx.select({ id: outreachCampaigns.id }).from(outreachCampaigns).where(and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, campaignId))).limit(1).for("update");
    if (!campaign) throw new Error("Email campaign not found");

    if (!uniqueIds.length) {
      return { requested: 0, added: 0, skippedMissingIdentity: 0, skippedDuplicate: 0, skippedSuppressed: 0 };
    }

    const rows = await getPeopleByIds(tx, uniqueIds);
    const emails = rows.flatMap(({ person }) => (person.email ? [person.email] : []));
    // Before any check: a concurrent enrollment of the same person waits here, then sees this one.
    await lockEnrollmentIdentities(tx, emails);
    const [existingRows, suppressedRows, policies] = await Promise.all([
      tx.select({ personId: outreachLeads.personId }).from(outreachLeads).where(and(eq(outreachLeads.campaignId, campaignId), inArray(outreachLeads.personId, uniqueIds))),
      emails.length
        ? tx.select({ email: suppressionList.email }).from(suppressionList).where(and(inOrg(suppressionList), inArray(sql`lower(${suppressionList.email})`, emails.map((email) => email.trim().toLowerCase()))))
        : [],
      tx.select({ personId: crmPersonContactPolicies.personId }).from(crmPersonContactPolicies)
        .where(and(eq(crmPersonContactPolicies.doNotContact, true), inArray(crmPersonContactPolicies.personId, rows.map(({ person }) => person.id)))),
    ]);
    const existing = new Set(existingRows.map((row) => row.personId));
    const suppressed = new Set(suppressedRows.map((row) => row.email.toLowerCase()));
    const blocked = new Set(policies.map((row) => row.personId));
    const { byPerson: otherType } = await enrollmentConflicts(tx, campaignId, { personIds: rows.map(({ person }) => person.id) });
    const additions = [];
    const result: AssignmentResult = { requested: uniqueIds.length, added: 0, skippedMissingIdentity: 0, skippedDuplicate: 0, skippedSuppressed: 0 };

    for (const { person } of rows) {
      if (!person.email || !z.email().safeParse(person.email.trim()).success) {
        result.skippedMissingIdentity += 1;
        continue;
      }
      if (blocked.has(person.id) || suppressed.has(person.email.trim().toLowerCase())) {
        result.skippedSuppressed += 1;
        continue;
      }
      if (existing.has(person.id)) {
        result.skippedDuplicate += 1;
        continue;
      }
      if (otherType.has(person.id)) {
        result.skippedOtherCampaignType = (result.skippedOtherCampaignType ?? 0) + 1;
        continue;
      }
      additions.push({ personId: person.id, campaignId, sequenceStatus: "pending" as const });
      existing.add(person.id);
    }
    if (additions.length) result.added = (await tx.insert(outreachLeads).values(additions).onConflictDoNothing().returning({ id: outreachLeads.id })).length;
    result.skippedMissingIdentity += uniqueIds.length - rows.length;
    return result;
  });
}

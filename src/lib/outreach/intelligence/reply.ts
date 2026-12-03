import "server-only";

import { and, eq, isNotNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { inOrg } from "@/lib/tenancy/scope";
import { outreachCampaigns, outreachLeads } from "../schema";

export async function approvedCampaignReplyBrief(personId: string, thread: string | null) {
  const exact = thread?.match(/^emailit:([0-9a-f-]{36})$/i)?.[1];
  const matches = await db.select({ intelligence: outreachCampaigns.intelligence }).from(outreachLeads)
    .innerJoin(outreachCampaigns, and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, outreachLeads.campaignId)))
    .where(and(eq(outreachLeads.personId, personId), isNotNull(outreachCampaigns.intelligence),
      exact ? eq(outreachLeads.id, exact) : eq(outreachCampaigns.status, "active"))).limit(2);
  const intelligence = matches.length === 1 ? matches[0].intelligence : null;
  if (!intelligence?.approvedAt) return null;
  return `Approved campaign brief v${intelligence.revision}. Use it for sales positioning and factual claims while respecting the customer's current request: ${JSON.stringify(intelligence.brief)}`;
}

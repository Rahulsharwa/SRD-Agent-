import "server-only";

import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { ClassificationCampaignSummary } from "@/lib/crm/ai/types";
import { db } from "@/lib/db";
import { approvedOrganizationProfile } from "@/lib/organization-intelligence/store";
import { inOrg } from "@/lib/tenancy/scope";
import { outreachCampaigns, outreachLeads } from "../schema";

export function emailitEnrollmentFromThread(threadId: string | null) {
  if (!threadId?.startsWith("emailit:")) return null;
  const id = z.uuid().safeParse(threadId.slice("emailit:".length));
  return id.success ? id.data : null;
}

export async function emailitReplyContext(threadId: string | null): Promise<ClassificationCampaignSummary | null> {
  const id = emailitEnrollmentFromThread(threadId);
  if (!id) return null;
  const [[campaign], profile] = await Promise.all([
    db.select({
      campaignId: outreachCampaigns.id, name: outreachCampaigns.name, status: outreachCampaigns.status,
      currentStep: outreachLeads.currentStep, enrollmentStatus: outreachLeads.sequenceStatus,
    }).from(outreachLeads)
      .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
      .where(and(inOrg(outreachCampaigns), eq(outreachLeads.id, id))).limit(1),
    approvedOrganizationProfile(),
  ]);
  if (!campaign) return null;
  return {
    channel: "email", source: "emailit", campaignId: campaign.campaignId, name: campaign.name, status: campaign.status,
    summary: profile ? JSON.stringify({
      company: profile.profile.company,
      services: profile.profile.services,
      communication: profile.profile.communication,
      restrictedClaims: profile.profile.sales.restrictedClaims,
    }).slice(0, 9000) : null,
    attributes: { currentStep: campaign.currentStep, enrollmentStatus: campaign.enrollmentStatus },
  };
}

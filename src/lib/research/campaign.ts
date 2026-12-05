import "server-only";

import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { people } from "@/lib/leads/schema";
import { outreachCampaigns, outreachLeads } from "@/lib/outreach/schema";
import { inOrg } from "@/lib/tenancy/scope";
import { personResearch, ResearchError, summarize } from "./store";

export async function campaignResearchSubject(campaignId: string, enrollmentId: string) {
  const [row] = await db.select({ personId: people.id, raw: people.raw }).from(outreachLeads)
    .innerJoin(outreachCampaigns, and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, outreachLeads.campaignId)))
    .innerJoin(people, and(inOrg(people), eq(people.id, outreachLeads.personId)))
    .where(and(eq(outreachCampaigns.id, campaignId), eq(outreachLeads.id, enrollmentId)));
  if (!row) throw new ResearchError("Campaign lead unavailable.", 404);
  return { personId: row.personId, imported: Boolean(row.raw.campaignBaserow) };
}

export async function campaignResearchView(campaignId: string, enrollmentId: string) {
  const { personId, imported } = await campaignResearchSubject(campaignId, enrollmentId);
  const row = await personResearch(personId);
  if (!row) return { imported, research: null };
  const { status, confidence, verification, notes, freshness, researchedAt, summary, facts, sources, emailStatus } = summarize(row);
  return { imported, research: { status, confidence, verification, notes, freshness, researchedAt, summary, facts,
    sources: sources.map(({ id, label, url, kind }) => ({ id, label, url, kind })), emailStatus, digest: row.digest,
  } };
}

export type CampaignResearchView = Awaited<ReturnType<typeof campaignResearchView>>;

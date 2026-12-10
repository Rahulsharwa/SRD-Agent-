import "server-only";

import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import { pipelineSwitches, type EmailCheck, type Enrichment, type LeadStage, type PipelinePhase, type PipelineView, type StepStatus, type StopReason } from "./types";

const LEAD_LIMIT = 200;

/** Leads that have reached a phase (the list a phase's view shows). */
const reached: Record<PipelinePhase | "all", string> = {
  all: "true",
  enrich: "true",
  verify: "l.enrich_status = 'done'",
  research: "l.verify_status = 'done'",
  sync: "l.stage IN ('sync','done') OR l.sync_status <> 'pending'",
};

export async function pipelineView(campaignId: string, phase: PipelinePhase | "all" = "all"): Promise<PipelineView | null> {
  const org = currentOrganizationId();
  const [campaign] = await db.execute<{ paused: boolean; note: string | null; phases: unknown }>(sql`
    SELECT pipeline_paused AS paused, pipeline_note AS note, pipeline_phases AS phases
    FROM discovery_campaigns WHERE organization_id = ${org} AND id = ${campaignId}`);
  if (!campaign) return null;

  const [counts] = await db.execute<Record<string, number | null>>(sql`
    SELECT count(*)::int AS total,
      count(*) FILTER (WHERE stage = 'enrich')::int AS enrich_waiting,
      count(*) FILTER (WHERE enrich_status = 'done')::int AS enrich_done,
      count(*) FILTER (WHERE stop_reason = 'no_match')::int AS enrich_no_match,
      count(*) FILTER (WHERE stop_reason = 'no_email')::int AS enrich_no_email,
      count(*) FILTER (WHERE stop_reason = 'enrich_failed')::int AS enrich_failed,
      count(*) FILTER (WHERE stage = 'verify')::int AS verify_waiting,
      count(*) FILTER (WHERE verify_status = 'done')::int AS verify_valid,
      count(*) FILTER (WHERE verify_status = 'invalid')::int AS verify_invalid,
      count(*) FILTER (WHERE stop_reason = 'verify_failed')::int AS verify_failed,
      count(*) FILTER (WHERE stage = 'research')::int AS research_waiting,
      count(*) FILTER (WHERE research_status = 'done')::int AS research_done,
      count(*) FILTER (WHERE research_status = 'failed')::int AS research_failed,
      count(*) FILTER (WHERE stage = 'sync')::int AS sync_waiting,
      count(*) FILTER (WHERE sync_status = 'done')::int AS sync_done,
      count(*) FILTER (WHERE stop_reason = 'sync_failed')::int AS sync_failed,
      (SELECT credits_left FROM discovery_leads c WHERE c.organization_id = ${org} AND c.campaign_id = ${campaignId}
        AND c.credits_left IS NOT NULL ORDER BY c.enriched_at DESC NULLS LAST LIMIT 1) AS credits_left
    FROM discovery_leads WHERE organization_id = ${org} AND campaign_id = ${campaignId}`);
  const n = (key: string) => Number(counts?.[key] ?? 0);

  const [{ unqueued }] = await db.execute<{ unqueued: number }>(sql`
    SELECT count(*)::int AS unqueued FROM people p
    WHERE p.organization_id = ${org} AND p.raw->>'discoveryCampaignId' = ${campaignId} AND p.linkedin_url IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM discovery_leads l WHERE l.organization_id = p.organization_id AND l.campaign_id = ${campaignId} AND l.person_id = p.id)`);

  const rows = await db.execute<{
    id: string; person_id: string; name: string | null; linkedin_url: string; stage: LeadStage; stop_reason: StopReason | null;
    enrich_status: StepStatus; verify_status: StepStatus; research_status: StepStatus; sync_status: StepStatus;
    enrichment: Enrichment | null; email_checks: EmailCheck[]; outreach_email: string | null; summary: string | null;
    icp: string | null; temperature: string | null; crm_record_id: string | null; baserow_row_id: number | null;
    last_error: string | null; updated_at: Date | string; title: string | null; company: string | null; location: string | null; leased: boolean;
  }>(sql`
    SELECT l.id, l.person_id, p.full_name AS name, l.linkedin_url, l.stage, l.stop_reason, l.enrich_status, l.verify_status,
      l.research_status, l.sync_status, l.enrichment, l.email_checks, l.outreach_email, l.crm_record_id, l.baserow_row_id,
      l.last_error, l.updated_at, p.title, coalesce(co.name, p.raw->>'companyName') AS company, p.raw->>'location' AS location,
      r.report->>'summary' AS summary, r.report->'icpFit'->>'value' AS icp, r.report->'temperature'->>'value' AS temperature,
      (l.lease_until IS NOT NULL AND l.lease_until > now()) AS leased
    FROM discovery_leads l
    JOIN people p ON p.id = l.person_id AND p.organization_id = l.organization_id
    LEFT JOIN companies co ON co.id = p.company_id AND co.organization_id = p.organization_id
    LEFT JOIN LATERAL (SELECT report FROM lead_research lr WHERE lr.organization_id = l.organization_id AND lr.person_id = l.person_id
      ORDER BY lr.researched_at DESC LIMIT 1) r ON true
    WHERE l.organization_id = ${org} AND l.campaign_id = ${campaignId} AND (${sql.raw(reached[phase])})
    ORDER BY l.updated_at DESC LIMIT ${LEAD_LIMIT}`);

  const leads = rows.map((row) => {
    const e = row.enrichment;
    return {
      id: row.id, personId: row.person_id, name: e?.person_name || row.name || "Unnamed", linkedinUrl: row.linkedin_url,
      stage: row.stage, stopReason: row.stop_reason, enrichStatus: row.enrich_status, verifyStatus: row.verify_status,
      researchStatus: row.research_status, syncStatus: row.sync_status,
      jobTitle: e?.job_title || row.title || "", company: e?.company_name || row.company || "", location: e?.location || row.location || "",
      email1: e?.email_1 ?? "", email2: e?.email_2 ?? "", mobile1: e?.mobile_1 ?? "",
      totalEmails: e?.total_emails ?? 0, totalMobiles: e?.total_mobiles ?? 0, contactStatus: e?.contact_status ?? null,
      researchHook: e?.research_hook ?? "", emailChecks: row.email_checks ?? [], outreachEmail: row.outreach_email,
      researchSummary: row.summary, icpFit: row.icp, temperature: row.temperature,
      crmRecordId: row.crm_record_id, baserowRowId: row.baserow_row_id, lastError: row.last_error,
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  });
  const activeRow = leads.find((lead, index) => rows[index].leased && !["done", "stopped"].includes(lead.stage));

  return {
    paused: campaign.paused, note: campaign.note, switches: pipelineSwitches(campaign.phases),
    creditsLeft: counts?.credits_left == null ? null : Number(counts.credits_left), total: n("total"),
    phases: {
      enrich: { waiting: n("enrich_waiting"), done: n("enrich_done"), noMatch: n("enrich_no_match"), noEmail: n("enrich_no_email"), failed: n("enrich_failed") },
      verify: { waiting: n("verify_waiting"), valid: n("verify_valid"), invalid: n("verify_invalid"), failed: n("verify_failed") },
      research: { waiting: n("research_waiting"), done: n("research_done"), failed: n("research_failed") },
      sync: { waiting: n("sync_waiting"), done: n("sync_done"), failed: n("sync_failed") },
    },
    active: activeRow ? { id: activeRow.id, name: activeRow.name, stage: activeRow.stage } : null,
    leads,
    stuckUnqueued: unqueued,
  };
}

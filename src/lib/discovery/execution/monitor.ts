import "server-only";

import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import { DiscoveryError } from "../store";
import type { Batch, Execution } from "./types";
import { signalHireApproval } from "./signalhire-approval";
import { campaignSpend } from "./worker";

export async function executionMonitor(campaignId: string, executionId?: string) {
  const org = currentOrganizationId();
  const [campaign] = await db.execute<{ revision: number; approved_revision: number | null }>(sql`
    SELECT revision, approved_revision FROM discovery_campaigns WHERE organization_id = ${org} AND id = ${campaignId}`);
  if (!campaign) throw new DiscoveryError("Discovery campaign unavailable.", 404);
  const columns = sql`id, campaign_id, revision, mode, status, budget_micros, created_at`;
  const history = await db.execute<Execution>(sql`SELECT ${columns}
    FROM discovery_executions WHERE organization_id = ${org} AND campaign_id = ${campaignId} ORDER BY created_at DESC, id DESC LIMIT 20`);
  const [selected] = executionId
    ? await db.execute<Execution>(sql`SELECT ${columns} FROM discovery_executions
      WHERE organization_id = ${org} AND campaign_id = ${campaignId} AND id = ${executionId}`)
    : history;
  if (executionId && !selected) throw new DiscoveryError("Discovery execution unavailable.", 404);

  const [batches, checkpoints, spend, report, keywordProfiles, keywordCounts, signalHire] = await Promise.all([
    selected ? db.execute<Pick<Batch, "id" | "position" | "reference" | "status" | "attempt" | "disposition" | "estimate_micros" | "settled_micros"> & {
      chunk_size: number | null; profile_cap: number | null; max_pages: number | null; pages: number; saved: number; duplicates: number; invalid: number;
    }>(sql`
      SELECT b.id, b.position, b.reference, b.status, b.attempt, b.disposition, b.estimate_micros, b.settled_micros,
        (b.candidate->'keyword'->>'resultsPerPage')::int AS chunk_size,
        coalesce(b.candidate->'keyword'->>'maxProfilesPerKeyword', b.candidate->'keyword'->>'maxProfiles')::int AS profile_cap,
        (b.candidate->'keyword'->>'maxPages')::int AS max_pages,
        stats.pages, stats.saved, stats.duplicates, stats.invalid
      FROM discovery_batches b CROSS JOIN LATERAL (
        SELECT count(*)::int AS pages, coalesce(sum((details->>'saved')::int), 0)::int AS saved,
          coalesce(sum((details->>'duplicates')::int), 0)::int AS duplicates,
          coalesce(sum((details->>'invalid')::int), 0)::int AS invalid
        FROM discovery_checkpoints c WHERE c.organization_id = b.organization_id AND c.execution_id = b.execution_id
          AND c.batch_id = b.id AND c.event IN ('keyword_page_saved','live_page_recovered')
      ) stats
      WHERE b.organization_id = ${org} AND b.execution_id = ${selected.id} ORDER BY b.position LIMIT 100`) : [],
    selected ? db.execute<{ id: string; event: string; created_at: string; batch_id: string | null; actor_id: string | null; page: string | null }>(sql`
      SELECT id, event, created_at, batch_id, actor_id, details->>'page' AS page FROM discovery_checkpoints
      WHERE organization_id = ${org} AND execution_id = ${selected.id} ORDER BY id DESC LIMIT 30`) : [],
    campaignSpend(db, campaignId, selected?.mode),
    selected ? db.execute<{ reservations: number; duplicates: number; review: number; pending: number; completed: number; failed: number }>(sql`
      SELECT count(DISTINCT identity_id)::int AS reservations,
        count(*) FILTER (WHERE disposition IN ('duplicate','existing'))::int AS duplicates,
        count(*) FILTER (WHERE disposition IN ('ambiguous','insufficient'))::int AS review,
        count(*) FILTER (WHERE status IN ('queued','reserved','in_flight','reconciling'))::int AS pending,
        count(*) FILTER (WHERE status = 'completed')::int AS completed,
        count(*) FILTER (WHERE status = 'failed')::int AS failed
      FROM discovery_batches WHERE organization_id = ${org} AND execution_id = ${selected.id}`) : [],
    selected ? db.execute<{ reference: string; source_ref: string; crm_id: string | null; name: string | null;
      title: string | null; company: string | null; headline: string | null; location: string | null }>(sql`
      SELECT a.reference, a.source_ref, p.full_name AS name, p.title, coalesce(co.name, p.raw->>'companyName') AS company,
        p.raw->>'headline' AS headline, p.raw->>'location' AS location, (
        SELECT r.id FROM crm_records r JOIN crm_pipelines p ON p.id = r.pipeline_id AND p.organization_id = r.organization_id
        WHERE r.person_id = i.person_id AND r.organization_id = a.organization_id AND p.is_default
        LIMIT 1
      ) AS crm_id
      FROM discovery_attributions a LEFT JOIN discovery_identities i ON i.id = a.identity_id AND i.organization_id = a.organization_id
      LEFT JOIN people p ON p.id = i.person_id AND p.organization_id = a.organization_id
      LEFT JOIN companies co ON co.id = p.company_id AND co.organization_id = a.organization_id
      WHERE a.organization_id = ${org} AND a.execution_id = ${selected.id} AND a.disposition = 'profile_saved'
      ORDER BY a.discovered_at, a.source_ref LIMIT ${selected.mode === "fixture" ? 100 : null}`) : [],
    selected ? db.execute<{ reservations: number; duplicates: number; review: number }>(sql`
      SELECT count(DISTINCT identity_id)::int AS reservations,
        count(*) FILTER (WHERE disposition IN ('duplicate','existing'))::int AS duplicates,
        count(*) FILTER (WHERE disposition IN ('ambiguous','insufficient'))::int AS review
      FROM discovery_attributions WHERE organization_id = ${org} AND execution_id = ${selected.id}
        AND source_ref LIKE 'keyword:%'`) : [],
    selected?.mode === "live_recovery" && selected.status === "completed" ? signalHireApproval(selected.id) : null,
  ]);
  const ceiling = selected?.budget_micros;
  const balance = ceiling == null ? null : BigInt(ceiling) - BigInt(spend.reserved) - BigInt(spend.in_flight) - BigInt(spend.settled);
  const remaining = balance === null ? null : balance < BigInt(0) ? "0" : String(balance);
  const counts = report[0] ?? null;
  if (counts && keywordCounts[0]) {
    counts.reservations += keywordCounts[0].reservations;
    counts.duplicates += keywordCounts[0].duplicates;
    counts.review += keywordCounts[0].review;
  }
  return { revision: campaign.revision, approved: campaign.approved_revision === campaign.revision,
    selected: selected ?? null, history, batches, checkpoints, keywordProfiles, signalHire, counts, budget: { ...spend, remaining } };
}

export type ExecutionMonitor = Awaited<ReturnType<typeof executionMonitor>>;

/** Each campaign's latest run, for the campaign list: status, when, and how many profiles it saved. */
export async function latestRuns(campaignIds: readonly string[]) {
  if (!campaignIds.length) return new Map<string, { status: string; mode: string; created_at: string; saved: number }>();
  const org = currentOrganizationId();
  const rows = await db.execute<{ campaign_id: string; status: string; mode: string; created_at: string; saved: number }>(sql`
    SELECT DISTINCT ON (e.campaign_id) e.campaign_id, e.status, e.mode, e.created_at,
      (SELECT count(*)::int FROM discovery_attributions a WHERE a.organization_id = e.organization_id
        AND a.execution_id = e.id AND a.disposition = 'profile_saved') AS saved
    FROM discovery_executions e
    WHERE e.organization_id = ${org} AND e.campaign_id IN (${sql.join(campaignIds.map((id) => sql`${id}`), sql`, `)})
    ORDER BY e.campaign_id, e.created_at DESC, e.id DESC`);
  return new Map(rows.map((row) => [row.campaign_id, row]));
}

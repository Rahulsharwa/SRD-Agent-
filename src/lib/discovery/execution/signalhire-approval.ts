import "server-only";

import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import type { LeadTransaction } from "@/lib/leads/records";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import { DiscoveryError } from "../store";
import { checkpoint, lockedExecution } from "./store";

export async function signalHireApproval(executionId: string, executor: Pick<LeadTransaction, "execute"> = db) {
  const org = currentOrganizationId();
  const [result] = await executor.execute<{ count: number; snapshot: string; profileIds: string[]; approvedIds: string[] }>(sql`
    WITH profiles AS (
      SELECT count(*)::int AS count,
        coalesce(array_agg(source_ref ORDER BY source_ref), ARRAY[]::text[]) AS ids,
        encode(sha256(convert_to(coalesce(jsonb_agg(jsonb_build_array(source_ref, reference, identity_id)
          ORDER BY source_ref)::text, '[]'), 'UTF8')), 'hex') AS snapshot
      FROM discovery_attributions WHERE organization_id = ${org} AND execution_id = ${executionId}
        AND disposition = 'profile_saved' AND reference IS NOT NULL
    )
    SELECT count, snapshot, ids AS "profileIds", ARRAY(
      SELECT DISTINCT selection.id
      FROM discovery_checkpoints c
      CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(c.details->'profileIds', to_jsonb(profiles.ids))) selection(id)
      WHERE c.organization_id = ${org} AND c.execution_id = ${executionId}
        AND c.event = 'signalhire_approved' AND c.details->>'snapshot' = profiles.snapshot
        AND selection.id = ANY(profiles.ids)
    ) AS "approvedIds" FROM profiles`);
  return result;
}

export async function approveSignalHire(campaignId: string, executionId: string, snapshot: string, selection: string[] | "all", actorId: string) {
  return db.transaction(async tx => {
    const [campaign] = await tx.execute<{ approved_revision: number | null }>(sql`
      SELECT approved_revision FROM discovery_campaigns WHERE organization_id = ${currentOrganizationId()}
        AND id = ${campaignId} FOR UPDATE`);
    const run = await lockedExecution(tx, campaignId, executionId);
    if (run.mode !== "live_recovery" || run.status !== "completed" || campaign?.approved_revision !== run.revision) {
      throw new DiscoveryError("SignalHire approval requires completed live profiles from the current approved revision.");
    }
    const approval = await signalHireApproval(executionId, tx);
    if (!approval.count || approval.snapshot !== snapshot) {
      throw new DiscoveryError("The discovered profiles changed. Refresh before approving SignalHire.");
    }
    const validIds = new Set(approval.profileIds);
    if (selection !== "all" && (!selection.length || selection.some(id => !validIds.has(id)))) {
      throw new DiscoveryError("Select profiles from this execution before approving SignalHire.");
    }
    const approvedIds = new Set(approval.approvedIds);
    const profileIds = [...new Set(selection === "all" ? approval.profileIds : selection)].filter(id => !approvedIds.has(id));
    if (profileIds.length) await checkpoint(tx, executionId, "signalhire_approved", {
      actorId, details: { snapshot, profileIds, count: profileIds.length, revision: run.revision },
    });
  });
}

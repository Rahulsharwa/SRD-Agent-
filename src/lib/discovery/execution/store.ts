import "server-only";

import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import type { LeadTransaction } from "@/lib/leads/records";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import type { DiscoveryConfig } from "../config";
import { defaultSerpLimits } from "../serp-limits";
import { serpRequest } from "../serp";
import { DiscoveryError } from "../store";
import { fixtureBatches, type FixtureBatch } from "./provider";
import type { Batch, Execution, ExecutionStatus } from "./types";

export const active = sql`status IN ('queued','running','paused','cancelling','reconciling','failed')`;
export const frozen = (status: ExecutionStatus) => status === "completed" || status === "cancelled";

export async function checkpoint(tx: LeadTransaction, executionId: string, event: string,
  options: { batchId?: string; actorId?: string; details?: object } = {}) {
  await tx.execute(sql`INSERT INTO discovery_checkpoints (organization_id, execution_id, batch_id, actor_id, event, details)
    VALUES (${currentOrganizationId()}, ${executionId}, ${options.batchId ?? null}, ${options.actorId ?? null}, ${event},
      ${JSON.stringify(options.details ?? {})}::jsonb)`);
}

export async function lockedExecution(tx: LeadTransaction, campaignId: string, executionId: string) {
  const [run] = await tx.execute<Execution>(sql`SELECT * FROM discovery_executions WHERE organization_id = ${currentOrganizationId()}
    AND campaign_id = ${campaignId} AND id = ${executionId} FOR UPDATE`);
  if (!run) throw new DiscoveryError("Discovery execution unavailable.", 404);
  return run;
}

export async function setExecutionStatus(tx: LeadTransaction, run: Execution, status: ExecutionStatus) {
  const org = currentOrganizationId();
  await tx.execute(sql`UPDATE discovery_executions SET status = ${status}, updated_at = now()
    WHERE organization_id = ${org} AND id = ${run.id}`);
}

export async function startExecution(campaignId: string, revision: number, requestKey: string, actorId: string,
  batches?: readonly FixtureBatch[], mode: "fixture" | "live" = "fixture") {
  return db.transaction(async (tx) => {
    const org = currentOrganizationId();
    const [campaign] = await tx.execute<{ config: DiscoveryConfig; revision: number; approved_revision: number | null }>(sql`
      SELECT c.revision, c.approved_revision, v.config FROM discovery_campaigns c
      JOIN discovery_config_versions v ON v.organization_id = c.organization_id AND v.campaign_id = c.id AND v.revision = c.revision
      WHERE c.organization_id = ${org} AND c.id = ${campaignId} FOR UPDATE OF c`);
    if (!campaign) throw new DiscoveryError("Discovery campaign unavailable.", 404);
    if (campaign.revision !== revision || campaign.approved_revision !== revision) {
      throw new DiscoveryError("Approve the current revision before starting a run.");
    }
    const [prior] = await tx.execute<Execution>(sql`SELECT * FROM discovery_executions WHERE organization_id = ${org}
      AND campaign_id = ${campaignId} AND (request_key = ${requestKey} OR ${active})
      ORDER BY (request_key = ${requestKey}) DESC LIMIT 1`);
    if (prior) return prior;
    const cap = campaign.config.budgetUsdCents;
    if (mode === "live" && campaign.config.method !== "keyword") throw new DiscoveryError("Live runs are available for AI Keyword Discovery only.", 422);
    const [run] = await tx.execute<Execution>(sql`INSERT INTO discovery_executions
      (organization_id, campaign_id, revision, request_key, budget_micros, mode)
      VALUES (${org}, ${campaignId}, ${revision}, ${requestKey}, ${cap === null ? null : cap * 10_000}, ${mode}) RETURNING *`);
    const config = campaign.config;
    const limits = config.method === "keyword" ? config.serp ?? defaultSerpLimits : defaultSerpLimits;
    const jobs = batches ? batches.slice(0, config.maxProfiles) : config.method === "keyword"
      ? config.keywords.map((spec, index) => ({
        sourceRef: "keyword:" + (index + 1),
        reference: serpRequest(spec, 1).keyword,
        candidate: { keyword: { spec, page: 1, maxPages: limits.maxPagesPerKeyword,
          resultsPerPage: limits.resultsPerPage, maxProfiles: config.maxProfiles, maxProfilesPerKeyword: config.maxProfilesPerKeyword ?? 0 } },
        // Unset = no cap below pages × 10. maxProfiles (default 100) has no field in the keyword editor, so it must not cap a keyword.
      }))
      : fixtureBatches.slice(0, config.maxProfiles);
    for (const [position, batch] of jobs.entries()) {
      await tx.execute(sql`INSERT INTO discovery_batches (organization_id, execution_id, position, source_ref, reference, candidate)
        VALUES (${org}, ${run.id}, ${position + 1}, ${batch.sourceRef}, ${batch.reference ?? null}, ${JSON.stringify(batch.candidate)}::jsonb)
        ON CONFLICT (execution_id, source_ref) DO NOTHING`);
    }
    await setExecutionStatus(tx, run, "queued");
    await checkpoint(tx, run.id, "started", { actorId, details: { revision, mode } });
    return run;
  });
}

export async function releaseIdentity(tx: LeadTransaction, batchId: string) {
  await tx.execute(sql`UPDATE discovery_identities SET enrichment_job_id = NULL WHERE organization_id = ${currentOrganizationId()}
    AND enrichment_job_id = ${batchId}`);
}

export async function changeExecution(campaignId: string, executionId: string,
  action: "pause" | "resume" | "cancel" | "retry", actorId: string, expectedAttempt?: number) {
  return db.transaction(async (tx) => {
    const org = currentOrganizationId();
    const run = await lockedExecution(tx, campaignId, executionId);
    if (frozen(run.status)) return run.status;
    let status: ExecutionStatus;
    if (action === "pause" && ["queued", "running", "reconciling", "paused"].includes(run.status)) {
      await tx.execute(sql`UPDATE discovery_batches SET lease_token = NULL, lease_until = NULL
        WHERE organization_id = ${org} AND execution_id = ${run.id} AND status = 'reserved'`);
      status = "paused";
    } else if (action === "resume" && run.status === "paused") {
      status = "queued";
    } else if (action === "retry" && run.status === "failed") {
      const [failed] = await tx.execute<Pick<Batch, "id" | "attempt" | "settled_micros" | "candidate">>(sql`SELECT id, attempt, settled_micros, candidate FROM discovery_batches
        WHERE organization_id = ${org} AND execution_id = ${run.id} AND status = 'failed' ORDER BY position LIMIT 1`);
      if (failed && !failed.candidate.keyword && failed.settled_micros && BigInt(failed.settled_micros) > BigInt(0)) throw new DiscoveryError("This batch already incurred a cost. Review the checkpoint before rerunning it.");
      if (!failed || failed.attempt !== expectedAttempt) throw new DiscoveryError("The failed batch changed. Refresh its status before retrying.");
      if (failed.attempt >= 4) throw new DiscoveryError("The retry limit for this batch was reached.");
      await tx.execute(sql`UPDATE discovery_batches SET status = 'queued', operation_version = operation_version + 1, provider_ref = NULL
        WHERE organization_id = ${org} AND id = ${failed.id}`);
      status = "queued";
    } else if (action === "cancel") {
      const cancelled = await tx.execute<Pick<Batch, "id" | "settled_micros">>(sql`UPDATE discovery_batches
        SET status = 'cancelled', released_micros = released_micros + held_micros, held_micros = 0, lease_token = NULL, lease_until = NULL
        WHERE organization_id = ${org} AND execution_id = ${run.id} AND status IN ('queued','reserved','failed') RETURNING id, settled_micros`);
      for (const batch of cancelled) {
        if (BigInt(batch.settled_micros ?? 0) === BigInt(0)) await releaseIdentity(tx, batch.id);
      }
      const [pending] = await tx.execute(sql`SELECT 1 FROM discovery_batches WHERE organization_id = ${org}
        AND execution_id = ${run.id} AND status IN ('in_flight','reconciling') LIMIT 1`);
      status = pending ? "cancelling" : "cancelled";
    } else if ((action === "resume" || action === "retry") && run.status === "queued") {
      return run.status;
    } else {
      throw new DiscoveryError("This control is unavailable in the current execution state.");
    }
    if (run.status !== status) {
      await setExecutionStatus(tx, run, status);
      await checkpoint(tx, run.id, action, { actorId, details: { from: run.status, to: status } });
    }
    return status;
  });
}

/** Record an operator's review without attaching conflicting evidence or merging CRM contacts. */
export async function acknowledgeIdentityReview(campaignId: string, executionId: string, batchId: string, actorId: string) {
  return db.transaction(async (tx) => {
    const org = currentOrganizationId();
    const run = await lockedExecution(tx, campaignId, executionId);
    const [batch] = await tx.execute<Pick<Batch, "status" | "disposition">>(sql`SELECT status, disposition FROM discovery_batches
      WHERE organization_id = ${org} AND execution_id = ${run.id} AND id = ${batchId}`);
    if (!batch) throw new DiscoveryError("Discovery batch unavailable.", 404);
    if (batch.disposition === "reviewed_excluded") return;
    if (batch.status !== "skipped" || !["ambiguous", "insufficient"].includes(batch.disposition ?? "")) {
      throw new DiscoveryError("This batch has no pending identity review.");
    }
    await tx.execute(sql`UPDATE discovery_batches SET disposition = 'reviewed_excluded'
      WHERE organization_id = ${org} AND execution_id = ${run.id} AND id = ${batchId}`);
    await checkpoint(tx, run.id, "identity_reviewed", { actorId, batchId, details: { prior: batch.disposition, decision: "keep_excluded" } });
  });
}

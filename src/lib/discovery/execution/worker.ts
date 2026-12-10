import "server-only";

import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { apiUsageEvents } from "@/lib/api-usage/schema";
import { db } from "@/lib/db";
import type { LeadTransaction } from "@/lib/leads/records";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import { reserveIdentity } from "./identity";
import { saveKeywordPage } from "./keyword-page";
import { mockKeywordProvider } from "./keyword-provider";
import { type DiscoveryAdapter, fixtureAdapter, type Candidate, type ProviderOperation, type ProviderOutcome } from "./provider";
import { checkpoint, frozen, lockedExecution, releaseIdentity, setExecutionStatus } from "./store";
import type { Batch, Execution } from "./types";

const leaseMs = 30_000;
const validCost = (value: number | null): value is number => value !== null && Number.isSafeInteger(value) && value >= 0;

type Lease = { run: Execution; batch: Batch; token: string; reconcile: boolean };
type WorkResult = "idle" | "blocked" | "processed" | "pending";

export async function campaignSpend(tx: Pick<LeadTransaction, "execute">, campaignId: string, mode: Execution["mode"] = "fixture") {
  const [totals] = await tx.execute<{ reserved: string; in_flight: string; settled: string; released: string }>(sql`
    SELECT coalesce(sum(b.held_micros) FILTER (WHERE b.status = 'reserved'), 0) AS reserved,
      coalesce(sum(b.held_micros) FILTER (WHERE b.status IN ('in_flight','reconciling')), 0) AS in_flight,
      coalesce(sum(b.settled_micros), 0) AS settled, coalesce(sum(b.released_micros), 0) AS released
    FROM discovery_batches b JOIN discovery_executions e ON e.organization_id = b.organization_id AND e.id = b.execution_id
    WHERE e.organization_id = ${currentOrganizationId()} AND e.campaign_id = ${campaignId} AND e.mode = ${mode}`);
  return totals;
}

async function advanceRun(tx: LeadTransaction, run: Execution) {
  const [next] = await tx.execute(sql`SELECT 1 FROM discovery_batches WHERE organization_id = ${currentOrganizationId()}
    AND execution_id = ${run.id} AND status NOT IN ('completed','skipped','cancelled') LIMIT 1`);
  if (!next) {
    const status = run.status === "cancelling" ? "cancelled" : "completed";
    await setExecutionStatus(tx, run, status);
    await checkpoint(tx, run.id, status);
  } else if (run.status !== "paused" && run.status !== "cancelling") {
    await setExecutionStatus(tx, run, "queued");
  }
}

export async function claimBatch(campaignId: string, executionId: string,
  adapter: DiscoveryAdapter | undefined = undefined, now = new Date()): Promise<Lease | null> {
  return db.transaction(async (tx) => {
    const org = currentOrganizationId();
    const run = await lockedExecution(tx, campaignId, executionId);
    if (frozen(run.status) || run.status === "paused" || run.status === "failed") return null;

    // Claim only the earliest unfinished position. A pending operation blocks later batches.
    const [batch] = await tx.execute<Batch>(sql`SELECT * FROM discovery_batches WHERE organization_id = ${org}
      AND execution_id = ${run.id} AND status NOT IN ('completed','skipped','cancelled') ORDER BY position LIMIT 1`);
    if (!batch) { await advanceRun(tx, run); return null; }
    if (batch.lease_until && new Date(batch.lease_until) > now) return null;
    const reconcile = batch.status === "in_flight" || batch.status === "reconciling";
    const token = randomUUID();
    const expires = new Date(now.getTime() + leaseMs).toISOString();
    let estimate = batch.estimate_micros === null ? null : Number(batch.estimate_micros);
    let held = Number(batch.held_micros);
    let identityId = batch.identity_id;

    if (!reconcile) {
      if (!batch.candidate.keyword) {
        const reservation = await reserveIdentity(tx, batch.candidate, batch.id);
        identityId = reservation.identityId;
        await tx.execute(sql`INSERT INTO discovery_attributions
          (organization_id, execution_id, source_ref, reference, identity_id, disposition)
          VALUES (${org}, ${run.id}, ${batch.source_ref}, ${batch.reference}, ${identityId}, ${reservation.disposition})
          ON CONFLICT (organization_id, execution_id, source_ref) DO NOTHING`);

        if (reservation.disposition !== "eligible") {
          await releaseIdentity(tx, batch.id);
          await tx.execute(sql`UPDATE discovery_batches SET status = 'skipped', disposition = ${reservation.disposition},
            identity_id = ${identityId}, released_micros = released_micros + held_micros, held_micros = 0,
            lease_token = NULL, lease_until = NULL WHERE organization_id = ${org} AND id = ${batch.id}`);
          await checkpoint(tx, run.id, "identity_skipped", { batchId: batch.id, details: { reason: reservation.disposition } });
          await advanceRun(tx, run);
          return null;
        }
      }
      if (batch.status !== "reserved") {
        estimate = (adapter ?? (batch.candidate.keyword ? mockKeywordProvider : fixtureAdapter)).estimate(batch.candidate);
        const spend = await campaignSpend(tx, campaignId, run.mode);
        const cap = run.budget_micros === null ? null : BigInt(run.budget_micros);
        const used = BigInt(spend.reserved) + BigInt(spend.in_flight) + BigInt(spend.settled);
        // A live run without a budget is bounded by its page and profile limits instead (as in n8n);
        // fixture runs keep requiring an approved cap.
        const overCap = cap === null ? run.mode !== "live" : used + BigInt(estimate ?? 0) > cap;
        const failure = !validCost(estimate) ? "cost_unknown" : estimate > 0 && overCap ? "budget_unavailable" : null;
        if (failure === "budget_unavailable" && batch.candidate.keyword) {
          await tx.execute(sql`UPDATE discovery_batches SET status = 'skipped', disposition = 'budget_limit'
            WHERE organization_id = ${org} AND execution_id = ${run.id} AND status = 'queued'`);
          await checkpoint(tx, run.id, "budget_limit", { batchId: batch.id, details: { estimateMicros: estimate } });
          await advanceRun(tx, run);
          return null;
        }
        if (failure) {
          await tx.execute(sql`UPDATE discovery_batches SET status = 'failed', disposition = ${failure}, identity_id = ${identityId},
            attempt = attempt + 1, estimate_micros = ${validCost(estimate) ? estimate : null}
            WHERE organization_id = ${org} AND id = ${batch.id}`);
          await setExecutionStatus(tx, run, "failed");
          await checkpoint(tx, run.id, "budget_blocked", { batchId: batch.id, details: { reason: failure } });
          return null;
        }
        held = estimate ?? 0;
      }
      if (identityId) await tx.execute(sql`UPDATE discovery_identities SET enrichment_job_id = ${batch.id}
        WHERE organization_id = ${org} AND id = ${identityId}`);
    }
    const [leased] = await tx.execute<Batch>(sql`UPDATE discovery_batches SET status = ${reconcile ? "reconciling" : "reserved"},
      identity_id = ${identityId}, disposition = ${reconcile ? batch.disposition : null}, lease_token = ${token}, lease_until = ${expires}::timestamptz,
      estimate_micros = ${estimate}, held_micros = ${held} WHERE organization_id = ${org} AND id = ${batch.id} RETURNING *`);
    if (run.status !== "cancelling") await setExecutionStatus(tx, run, reconcile ? "reconciling" : "running");
    await checkpoint(tx, run.id, reconcile ? "reconciliation_claimed" : "budget_reserved",
      { batchId: batch.id, details: { micros: held, recovered: Boolean(batch.lease_token) } });
    return { run, batch: leased, token, reconcile };
  });
}

async function beginSubmission(campaignId: string, lease: Lease) {
  return db.transaction(async (tx) => {
    const org = currentOrganizationId();
    const run = await lockedExecution(tx, campaignId, lease.run.id);
    if (run.status !== "running") return false;
    const [batch] = await tx.execute<Batch>(sql`SELECT * FROM discovery_batches WHERE organization_id = ${org}
      AND id = ${lease.batch.id} AND lease_token = ${lease.token} AND lease_until > now() AND status = 'reserved'`);
    if (!batch) return false;
    const identity = batch.candidate.keyword ? null : await reserveIdentity(tx, batch.candidate, batch.id);
    if (identity && (identity.disposition !== "eligible" || batch.identity_id !== identity.identityId)) {
      const reason = identity.disposition === "eligible" ? "ambiguous" : identity.disposition;
      await releaseIdentity(tx, batch.id);
      await tx.execute(sql`UPDATE discovery_batches SET status = 'skipped', disposition = ${reason},
        held_micros = 0, released_micros = released_micros + held_micros, lease_token = NULL, lease_until = NULL
        WHERE organization_id = ${org} AND id = ${batch.id}`);
      await checkpoint(tx, run.id, "identity_recheck_skipped", { batchId: batch.id, details: { reason } });
      await advanceRun(tx, run);
      return false;
    }
    await tx.execute(sql`UPDATE discovery_batches SET status = 'in_flight', attempt = attempt + 1
      WHERE organization_id = ${org} AND id = ${batch.id}`);
    await checkpoint(tx, run.id, "submission_marked", { batchId: batch.id, details: { operationVersion: batch.operation_version } });
    return true;
  });
}

export async function settleBatch(campaignId: string, lease: Lease, outcome: ProviderOutcome, result?: Candidate) {
  return db.transaction(async (tx) => {
    const org = currentOrganizationId();
    const run = await lockedExecution(tx, campaignId, lease.run.id);
    const [batch] = await tx.execute<Batch>(sql`SELECT * FROM discovery_batches WHERE organization_id = ${org}
      AND id = ${lease.batch.id} AND lease_token = ${lease.token} AND status IN ('in_flight','reconciling')`);
    if (!batch) return "idle" as const; // A later lease owns the settlement, or the event was already applied.

    const providerRef = outcome.providerRef ?? batch.provider_ref;
    const actual = outcome.state === "pending" ? null : outcome.actualMicros;
    const hold = Number(batch.held_micros);
    const pending = outcome.state === "pending" || !validCost(actual) || actual > hold;
    if (pending) {
      await tx.execute(sql`UPDATE discovery_batches SET status = 'reconciling', provider_ref = ${providerRef},
        disposition = ${validCost(actual) && actual > hold ? "cost_above_reservation" : "outcome_unknown"},
        lease_token = NULL, lease_until = NULL WHERE organization_id = ${org} AND id = ${batch.id}`);
      if (run.status !== "paused" && run.status !== "cancelling") await setExecutionStatus(tx, run, "reconciling");
      await checkpoint(tx, run.id, "reconciliation_pending", { batchId: batch.id, details: { observedMicros: actual } });
      return "pending" as const;
    }

    const status = outcome.state === "cancelled" || (run.status === "cancelling" && batch.candidate.keyword) ? "cancelled"
      : outcome.state === "complete" ? "completed" : run.status === "cancelling" ? "cancelled" : "failed";
    if (batch.candidate.keyword) {
      const resultStatus = await saveKeywordPage(tx, run, batch, result?.keywordResult, status, actual, providerRef);
      if (resultStatus === "failed") await setExecutionStatus(tx, run, "failed");
      else await advanceRun(tx, run);
      return "processed" as const;
    }
    await tx.execute(sql`UPDATE discovery_batches SET status = ${status}, provider_ref = ${providerRef}, disposition = NULL,
      normalized_result = ${result ? JSON.stringify(result) : null}::jsonb,
      held_micros = 0, settled_micros = coalesce(settled_micros, 0) + ${actual},
      released_micros = released_micros + ${hold - actual}, lease_token = NULL, lease_until = NULL
      WHERE organization_id = ${org} AND id = ${batch.id}`);
    if (status === "cancelled" && actual === 0 && BigInt(batch.settled_micros ?? 0) === BigInt(0)) await releaseIdentity(tx, batch.id);
    // Fixture costs are visible to the discovery operator and classified as simulated in the central ledger.
    // Leave billable cost columns null so workspace spend reports contain real charges only.
    await tx.insert(apiUsageEvents).values({
      organizationId: org, provider: fixtureAdapter.name, action: "discovery_enrichment", executionId: run.id,
      campaignId, leadId: batch.identity_id, requestId: `${batch.id}:${batch.operation_version}`,
      status: `fixture_${status}`, latencyMs: 0, retryCount: Math.max(0, batch.attempt - 1),
      pricingSnapshot: { simulated: true, actualUsdMicros: actual, estimatedUsdMicros: Number(batch.estimate_micros) },
    });
    await checkpoint(tx, run.id, "budget_settled", { batchId: batch.id, details: { status, actualMicros: actual } });
    if (status === "failed") await setExecutionStatus(tx, run, "failed");
    else await advanceRun(tx, run);
    return "processed" as const;
  });
}

/** Processes one ordered unit. There is no new polling loop or live provider registry. */
export async function advanceFixture(campaignId: string, executionId: string,
  override?: DiscoveryAdapter): Promise<WorkResult> {
  const lease = await claimBatch(campaignId, executionId, override);
  if (!lease) return "idle";
  const adapter = override ?? (lease.batch.candidate.keyword ? mockKeywordProvider : fixtureAdapter);
  const operation: ProviderOperation = {
    idempotencyKey: `${lease.batch.id}:${lease.batch.operation_version}`,
    candidate: lease.batch.candidate,
    providerRef: lease.batch.provider_ref,
  };
  if (!lease.reconcile && !await beginSubmission(campaignId, lease)) return "blocked";
  let outcome: ProviderOutcome;
  let result: Candidate | undefined;
  try {
    outcome = lease.reconcile
      ? lease.run.status === "cancelling" && adapter.cancel ? await adapter.cancel(operation)
        : operation.providerRef && lease.batch.disposition !== "cost_above_reservation"
          ? await adapter.status(operation) : await adapter.reconcile(operation)
      : await adapter.submit(operation);
    if (outcome.state === "complete") {
      const completed = { ...operation, providerRef: outcome.providerRef };
      result = adapter.normalize(await adapter.results(completed));
    }
  } catch {
    outcome = { state: "pending" };
  }
  return settleBatch(campaignId, lease, outcome, result);
}

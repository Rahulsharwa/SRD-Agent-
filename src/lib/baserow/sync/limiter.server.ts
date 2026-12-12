import "server-only";

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { inOrg } from "@/lib/tenancy/scope";
import { BaserowLimitError, retryAfterSeconds, type FetchLike } from "../client";
import { baserowConnections, baserowQuotaGroups, baserowRateSlots } from "../schema";
import { admission, afterFailure, countsAgainstCircuit, type CircuitState, type SyncLimits } from "./limits";

/**
 * The sync's requests to Baserow go through here (plan §7): a slot from the
 * quota group's shared semaphore (baserow_rate_slots, at most
 * `max_concurrency` at once across every worker and instance), and the
 * group's circuit (baserow_quota_groups: after N availability failures in a
 * row it opens for the cooldown, then lets one request probe). A 429's
 * Retry-After pauses the whole group. Refusals are BaserowLimitError, raised
 * before anything is sent.
 */

export type QuotaGroupRef = { organizationId: string; quotaGroupId: string; maxConcurrency: number };

const POLL_MS = 200;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function quotaGroupFor(connectionId: string): Promise<QuotaGroupRef | null> {
  const [row] = await db.select({ organizationId: baserowQuotaGroups.organizationId, quotaGroupId: baserowQuotaGroups.id, maxConcurrency: baserowQuotaGroups.maxConcurrency })
    .from(baserowConnections)
    .innerJoin(baserowQuotaGroups, and(eq(baserowQuotaGroups.organizationId, baserowConnections.organizationId), eq(baserowQuotaGroups.id, baserowConnections.quotaGroupId)))
    .where(and(inOrg(baserowConnections), eq(baserowConnections.id, connectionId)));
  return row ?? null;
}

/** Takes a free slot (one whose lease ran out), or null when all are held. */
export async function acquireSlot(group: QuotaGroupRef, holder: string, leaseMs: number): Promise<number | null> {
  const rows = await db.execute<{ slot: number }>(sql`
    with free as (
      select s as slot from generate_series(1, ${Math.max(1, group.maxConcurrency)}::int) s
      where not exists (
        select 1 from baserow_rate_slots r
        where r.organization_id = ${group.organizationId} and r.quota_group_id = ${group.quotaGroupId} and r.slot = s and r.lease_until > now()
      )
      order by random() limit 1
    )
    insert into baserow_rate_slots (organization_id, quota_group_id, slot, holder, lease_until, updated_at)
    select ${group.organizationId}::uuid, ${group.quotaGroupId}::uuid, slot, ${holder}, now() + ${`${leaseMs} milliseconds`}::interval, now() from free
    on conflict (organization_id, quota_group_id, slot) do update
      set holder = excluded.holder, lease_until = excluded.lease_until, updated_at = now()
      where baserow_rate_slots.lease_until <= now()
    returning slot`);
  return rows[0]?.slot ?? null;
}

export async function releaseSlot(group: QuotaGroupRef, slot: number, holder: string) {
  await db.update(baserowRateSlots).set({ holder: null, leaseUntil: sql`now()`, updatedAt: new Date() })
    .where(and(eq(baserowRateSlots.organizationId, group.organizationId), eq(baserowRateSlots.quotaGroupId, group.quotaGroupId),
      eq(baserowRateSlots.slot, slot), eq(baserowRateSlots.holder, holder)));
}

/** "go", "probe" (this request is the one half-open try) or a refusal. */
async function admit(group: QuotaGroupRef, limits: SyncLimits): Promise<"go" | "probe"> {
  const [row] = await db.select({ state: baserowQuotaGroups.circuitState, cooldownUntil: baserowQuotaGroups.cooldownUntil })
    .from(baserowQuotaGroups).where(and(eq(baserowQuotaGroups.organizationId, group.organizationId), eq(baserowQuotaGroups.id, group.quotaGroupId)));
  if (!row) return "go";
  const now = new Date();
  const decision = admission(row.state as CircuitState, row.cooldownUntil, now);
  if (decision === "go") return "go";
  if (decision === "wait") {
    throw new BaserowLimitError("Baserow is paused after repeated failures; trying again shortly.", "circuit_open", Math.max(1_000, (row.cooldownUntil?.getTime() ?? now.getTime()) - now.getTime()));
  }
  // Cooled down: exactly one request flips to half-open and probes; the probe window keeps the others waiting.
  const flipped = await db.update(baserowQuotaGroups).set({
    circuitState: "half_open", cooldownUntil: sql`now() + ${`${limits.httpTimeoutMs + 5_000} milliseconds`}::interval`, updatedAt: new Date(),
  }).where(and(eq(baserowQuotaGroups.organizationId, group.organizationId), eq(baserowQuotaGroups.id, group.quotaGroupId),
    sql`${baserowQuotaGroups.circuitState} <> 'closed'`, sql`(${baserowQuotaGroups.cooldownUntil} is null or ${baserowQuotaGroups.cooldownUntil} <= now())`))
    .returning({ id: baserowQuotaGroups.id });
  if (!flipped.length) throw new BaserowLimitError("Baserow is being retried by another request; waiting.", "circuit_open", limits.circuitCooldownMs);
  return "probe";
}

async function recordSuccess(group: QuotaGroupRef) {
  // A probe that worked also ends its probe window, which was held as cooldown_until; a Retry-After pause on a closed circuit stays.
  await db.update(baserowQuotaGroups).set({
    circuitState: "closed", consecutiveFailures: 0, circuitOpenedAt: null, updatedAt: new Date(),
    cooldownUntil: sql`case when ${baserowQuotaGroups.circuitState} = 'closed' then ${baserowQuotaGroups.cooldownUntil} else null end`,
  })
    .where(and(eq(baserowQuotaGroups.organizationId, group.organizationId), eq(baserowQuotaGroups.id, group.quotaGroupId),
      sql`(${baserowQuotaGroups.circuitState} <> 'closed' or ${baserowQuotaGroups.consecutiveFailures} <> 0)`));
}

async function recordFailure(group: QuotaGroupRef, limits: SyncLimits, retryAfter: number | null) {
  const [row] = await db.select({ state: baserowQuotaGroups.circuitState, failures: baserowQuotaGroups.consecutiveFailures })
    .from(baserowQuotaGroups).where(and(eq(baserowQuotaGroups.organizationId, group.organizationId), eq(baserowQuotaGroups.id, group.quotaGroupId)));
  if (!row) return;
  const next = afterFailure(row.state as CircuitState, row.failures, limits.circuitFailures);
  const pauseMs = Math.max(next.open ? limits.circuitCooldownMs : 0, retryAfter ? Math.min(retryAfter, 900) * 1000 : 0);
  await db.update(baserowQuotaGroups).set({
    consecutiveFailures: sql`${baserowQuotaGroups.consecutiveFailures} + 1`,
    ...(next.open ? { circuitState: "open" as const, circuitOpenedAt: new Date() } : {}),
    ...(pauseMs ? { cooldownUntil: sql`greatest(coalesce(${baserowQuotaGroups.cooldownUntil}, now()), now() + ${`${pauseMs} milliseconds`}::interval)` } : {}),
    updatedAt: new Date(),
  }).where(and(eq(baserowQuotaGroups.organizationId, group.organizationId), eq(baserowQuotaGroups.id, group.quotaGroupId)));
  if (next.open && row.state !== "open") console.warn(`[baserow sync] quota group ${group.quotaGroupId} paused after ${next.failures} failures`);
}

/** Wraps a fetch so every request holds a slot and respects the circuit. */
export function limitedFetch(group: QuotaGroupRef, limits: SyncLimits, inner: FetchLike = (input, init) => fetch(input, init)): FetchLike {
  return async (input, init) => {
    await admit(group, limits);
    const holder = randomUUID();
    let slot: number | null = null;
    const deadline = Date.now() + limits.slotWaitMs;
    while ((slot = await acquireSlot(group, holder, limits.httpTimeoutMs + 5_000)) === null) {
      if (Date.now() >= deadline) throw new BaserowLimitError("Every Baserow slot for this account is busy; waiting for a turn.", "busy", 2_000);
      await sleep(POLL_MS);
    }
    try {
      let response: Response;
      try {
        response = await inner(input, init);
      } catch (error) {
        await recordFailure(group, limits, null);
        throw error;
      }
      if (countsAgainstCircuit(response.status)) await recordFailure(group, limits, retryAfterSeconds(response.headers.get("retry-after")));
      else await recordSuccess(group);
      return response;
    } finally {
      await releaseSlot(group, slot, holder);
    }
  };
}

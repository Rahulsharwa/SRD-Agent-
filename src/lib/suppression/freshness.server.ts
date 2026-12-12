import "server-only";

import { and, eq, inArray } from "drizzle-orm";
import { baserowTables, baserowWorkspaces } from "@/lib/baserow/schema";
import { channelRules } from "@/lib/channels/rules.server";
import { db } from "@/lib/db";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { FRESHNESS_TABLE_KEYS, freshnessOf, type Freshness } from "./freshness";

const cache = new Map<string, { at: number; value: Freshness }>();
const TTL_MS = 30_000;

/** The organization's suppression freshness, cached 30 s per organization. */
export async function suppressionFreshness(now = new Date()): Promise<Freshness> {
  const organizationId = currentOrganizationId();
  const hit = cache.get(organizationId);
  if (hit && now.getTime() - hit.at < TTL_MS) return hit.value;
  const rows = await db.select({ at: baserowTables.lastReconciledAt }).from(baserowTables)
    .innerJoin(baserowWorkspaces, and(eq(baserowWorkspaces.id, baserowTables.workspaceId), eq(baserowWorkspaces.organizationId, baserowTables.organizationId)))
    .where(and(inOrg(baserowTables), eq(baserowWorkspaces.purpose, "leads_crm"), inArray(baserowTables.key, [...FRESHNESS_TABLE_KEYS])));
  const rules = await channelRules("general");
  const value = freshnessOf(rows.map((row) => row.at), {
    warningMinutes: rules.suppressionFreshnessWarningMinutes, pauseMinutes: rules.suppressionFreshnessPauseMinutes,
  }, now);
  cache.set(organizationId, { at: now.getTime(), value });
  return value;
}

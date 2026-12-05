import "server-only";

import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import type { LeadTransaction } from "@/lib/leads/records";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import type { DiscoveryConfig } from "./config";
import { coverageReport } from "./memory-schema";
import { keywordKey, normalizeTerm, type KeywordSpec } from "./keyword";

export type Coverage = {
  pages: number[];
  checkpoint?: string;
  confirmedExhausted?: boolean;
  uniqueProfiles?: number;
  duplicateProfiles?: number;
  enriched?: number;
  verified?: number;
  qualified?: number;
  usageUnits?: number;
  costUsdMicros?: string;
};
type Event = {
  state: "approved" | "partial" | "completed" | "exhausted";
  details: Coverage;
  campaign_id: string;
  revision: number;
  occurred_at: string;
};
export type Novelty = { status: "new" | "related" | "approved" | "partial" | "completed" | "exhausted"; history?: Event; firstExecutedAt?: string };
type Search = { kind: "keyword" | "company"; original: KeywordSpec | string; normalized: unknown[]; fingerprint: string };
type Executor = Pick<LeadTransaction, "execute">;

const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex");
export function keywordSearch(spec: KeywordSpec): Search {
  const key = keywordKey(spec);
  return { kind: "keyword", original: spec, normalized: JSON.parse(key), fingerprint: fingerprint("keyword:" + key) };
}
function companySearch(name: string): Search {
  const normalized = [normalizeTerm(name)];
  return { kind: "company", original: name, normalized, fingerprint: fingerprint("company:" + normalized[0]) };
}
export async function lockDiscoveryMemory(tx: Executor) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('discovery-memory:' || ${currentOrganizationId()}::text, 0))`);
}
export async function searchNovelty(spec: KeywordSpec, tx: Executor = db): Promise<Novelty> {
  const org = currentOrganizationId();
  const search = keywordSearch(spec);
  const [history] = await tx.execute<Event & { first_executed_at: string | null }>(sql`
    SELECT h.state, h.details, h.campaign_id, h.revision, h.occurred_at,
      min(h.occurred_at) FILTER (WHERE h.state <> 'approved') OVER () AS first_executed_at
    FROM discovery_search_history h
    WHERE h.organization_id = ${org} AND h.fingerprint = ${search.fingerprint}
    ORDER BY (h.state <> 'approved') DESC, h.occurred_at DESC, h.event_key DESC LIMIT 1`);
  if (history) return { status: history.state, history, firstExecutedAt: history.first_executed_at ?? undefined };
  const [industry, position, country] = search.normalized;
  const [related] = await tx.execute<Event>(sql`
    SELECT h.state, h.details, h.campaign_id, h.revision, h.occurred_at
    FROM discovery_search_history h JOIN discovery_search_identities i USING (organization_id, fingerprint)
    WHERE h.organization_id = ${org} AND i.kind = 'keyword' AND i.normalized->>2 = ${country as string}
      AND (i.normalized->>0 = ${industry as string} OR i.normalized->>1 = ${position as string})
    ORDER BY h.occurred_at DESC LIMIT 1`);
  return related ? { status: "related", history: related } : { status: "new" };
}
async function insertSearchEvent(tx: Executor, search: Search, input: {
  campaignId: string; revision: number; eventKey: string; state: Event["state"]; executionId?: string; details?: Coverage;
}) {
  const org = currentOrganizationId();
  await tx.execute(sql`INSERT INTO discovery_search_identities (organization_id, fingerprint, kind, original, normalized)
    VALUES (${org}, ${search.fingerprint}, ${search.kind}, ${JSON.stringify(search.original)}::jsonb, ${JSON.stringify(search.normalized)}::jsonb)
    ON CONFLICT DO NOTHING`);
  await tx.execute(sql`INSERT INTO discovery_search_history
    (organization_id, fingerprint, campaign_id, revision, event_key, execution_id, state, details)
    VALUES (${org}, ${search.fingerprint}, ${input.campaignId}, ${input.revision}, ${input.eventKey},
      ${input.executionId ?? null}, ${input.state}, ${JSON.stringify(input.details ?? { pages: [] })}::jsonb)
    ON CONFLICT DO NOTHING`);
}
export async function approvalMemoryIssues(tx: Executor, config: DiscoveryConfig): Promise<string[]> {
  if (config.method !== "keyword") return [];
  const issues = [];
  for (const [index, keyword] of config.keywords.entries()) {
    const { status } = await searchNovelty(keyword, tx);
    if (keyword.policy === "refresh") {
      if (!config.budgetUsdCents || !["partial", "completed", "exhausted"].includes(status)) {
        issues.push("Keyword " + (index + 1) + " needs prior execution and a budget for an explicit refresh.");
      }
    } else if (keyword.policy === "continue" ? status !== "partial" : ["partial", "completed", "exhausted"].includes(status)) {
      issues.push("Keyword " + (index + 1) + " has " + status + " coverage. Choose continuation for partial coverage or a budgeted refresh.");
    }
  }
  return issues;
}
export async function recordApprovedSearches(tx: Executor, campaignId: string, revision: number, config: DiscoveryConfig) {
  const searches = config.method === "keyword" ? config.keywords.map(keywordSearch)
    : config.method === "company" ? config.companies.map(companySearch) : [];
  for (const search of searches) await insertSearchEvent(tx, search, { campaignId, revision, eventKey: "approval", state: "approved" });
}

/** Ingest only explicit coverage evidence from a trusted Stage 2 checkpoint. Fixture settlement alone is never coverage. */
export async function ingestSearchCheckpoint(executionId: string, checkpointId: string) {
  return db.transaction(async (tx) => {
    const org = currentOrganizationId();
    await lockDiscoveryMemory(tx);
    const [row] = await tx.execute<{ campaign_id: string; revision: number; config: DiscoveryConfig; details: unknown }>(sql`
      SELECT e.campaign_id, e.revision, v.config, c.details FROM discovery_checkpoints c
      JOIN discovery_executions e ON e.organization_id = c.organization_id AND e.id = c.execution_id
      JOIN discovery_config_versions v ON v.organization_id = e.organization_id AND v.campaign_id = e.campaign_id AND v.revision = e.revision
      WHERE c.organization_id = ${org} AND c.execution_id = ${executionId} AND c.id = ${checkpointId}::bigint AND c.event = 'search_coverage'`);
    if (!row) return false;
    const evidence = coverageReport.parse(row.details);
    const spec = row.config.method === "keyword" ? row.config.keywords[evidence.position - 1] : null;
    const company = row.config.method === "company" ? row.config.companies[evidence.position - 1] : null;
    if (!spec && !company) return false;
    const search = spec ? keywordSearch(spec) : companySearch(company!);
    const previous = await tx.execute<{ details: Coverage; state: Event["state"] }>(sql`
      SELECT details, state FROM discovery_search_history WHERE organization_id = ${org}
      AND fingerprint = ${search.fingerprint} AND execution_id = ${executionId} ORDER BY occurred_at, event_key`);
    const pages = [...new Set([...previous.flatMap(({ details }) => details.pages), ...evidence.coverage.pages])].sort((a, b) => a - b);
    const exhausted = evidence.coverage.confirmedExhausted || previous.some((event) => event.state === "exhausted");
    const complete = evidence.complete || previous.some((event) => event.state === "completed");
    await insertSearchEvent(tx, search, {
      campaignId: row.campaign_id, revision: row.revision, eventKey: executionId + ":" + checkpointId,
      state: exhausted ? "exhausted" : complete ? "completed" : "partial",
      executionId, details: { ...previous.at(-1)?.details, ...evidence.coverage, pages, ...(exhausted ? { confirmedExhausted: true } : {}) },
    });
    return true;
  });
}
export async function recentSearchMemory() {
  return db.execute<{ fingerprint: string; kind: string; original: unknown; state: string; details: Coverage }>(sql`
    SELECT i.fingerprint, i.kind, i.original, h.state, h.details FROM discovery_search_identities i
    JOIN LATERAL (SELECT state, details, occurred_at FROM discovery_search_history h
      WHERE h.organization_id = i.organization_id AND h.fingerprint = i.fingerprint
      ORDER BY (h.state <> 'approved') DESC, h.occurred_at DESC, h.event_key DESC LIMIT 1) h ON true
    WHERE i.organization_id = ${currentOrganizationId()} ORDER BY h.occurred_at DESC LIMIT 35`);
}

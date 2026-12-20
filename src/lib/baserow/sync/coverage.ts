/**
 * Which Baserow tables the sync covers, by workspace purpose (client-safe).
 * adapters.server.ts has one adapter for each (coverage.test.ts keeps them
 * equal); suppression freshness counts only the covered tables that can
 * carry a block. The rest of the blueprints arrive with the phases that own
 * their data.
 */
export const SYNCED_TABLES = {
  leads_crm: ["leads", "companies", "lead_lists", "import_history", "suppressions", "discovery_campaigns", "discovered_leads"],
  campaigns: ["campaigns", "enrollments", "emails", "daily_analytics", "api_usage"],
} as const;

export type SyncedPurpose = keyof typeof SYNCED_TABLES;

export function isSyncedTable(purpose: string, key: string): boolean {
  return (SYNCED_TABLES as Record<string, readonly string[]>)[purpose]?.includes(key) ?? false;
}

/** Tables that can block a person (plan §5.1): re-read on the short clock, and the suppression freshness clock. */
export const BLOCKING_TABLE_KEYS = ["leads", "crm_pipeline", "suppressions"] as const;

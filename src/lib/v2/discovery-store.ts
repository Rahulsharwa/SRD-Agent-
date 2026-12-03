import "server-only";

import { and, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { listIntegrationConnections } from "@/lib/grid/providers";
import { listPlatformStatus } from "@/lib/platform/credentials";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import type { DiscoveryEntry, DiscoverySource } from "./discovery";
import { providerStatus } from "./provider-config";
import { leadDiscoverySearches } from "./schema";

function entry(row: typeof leadDiscoverySearches.$inferSelect): DiscoveryEntry {
  return { id: row.id, kind: row.kind, criteria: row.criteria, createdAt: row.createdAt.toISOString() };
}

export async function discoveryHistory() {
  const latest = (kind: DiscoveryEntry["kind"]) => db.select().from(leadDiscoverySearches)
    .where(and(inOrg(leadDiscoverySearches), eq(leadDiscoverySearches.kind, kind)))
    .orderBy(desc(leadDiscoverySearches.createdAt), desc(leadDiscoverySearches.id)).limit(25);
  const [saved, previews] = await Promise.all([latest("saved"), latest("preview")]);
  return { saved: saved.map(entry), previews: previews.map(entry) };
}

export async function recordDiscovery(input: Pick<DiscoveryEntry, "criteria" | "kind">) {
  const [row] = await db.insert(leadDiscoverySearches).values({ ...input, organizationId: currentOrganizationId() }).returning();
  return entry(row);
}

export async function discoverySources(): Promise<DiscoverySource[]> {
  const [apify, signalhire, platforms, apollo, companyenrich] = await Promise.all([
    providerStatus("apify"), providerStatus("signalhire"), listPlatformStatus(),
    listIntegrationConnections("apollo"), listIntegrationConnections("companyenrich"),
  ]);
  return [
    { id: "apify", status: apify.check?.ok ? "connected" : apify.configured ? "configured" : "disconnected" },
    { id: "linkedin", status: platforms.some((item) => item.key === "unipile" && item.connected) ? "connected" : "disconnected" },
    { id: "signalhire", status: signalhire.check?.ok ? "connected" : signalhire.configured ? "configured" : "disconnected" },
    { id: "apollo", status: apollo.some((item) => item.verified) ? "connected" : apollo.some((item) => item.configured) ? "configured" : "disconnected" },
    { id: "companyenrich", status: companyenrich.some((item) => item.verified) ? "connected" : companyenrich.some((item) => item.configured) ? "configured" : "disconnected" },
  ];
}

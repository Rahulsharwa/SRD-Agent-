import "server-only";

import { and, count, desc, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { approvalMemoryIssues, lockDiscoveryMemory, recordApprovedSearches } from "./memory";
import { configurationIssues, type DiscoveryConfig } from "./config";
import { discoveryCampaigns as campaigns, discoveryConfigVersions as versions } from "./schema";

export class DiscoveryError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

const campaignScope = (id: string) => and(inOrg(campaigns), eq(campaigns.id, id));
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function lockedCampaign(tx: Transaction, id: string, revision: number) {
  const [campaign] = await tx.select().from(campaigns).where(campaignScope(id)).for("update");
  if (!campaign) throw new DiscoveryError("Discovery campaign unavailable.", 404);
  if (campaign.revision !== revision) throw new DiscoveryError("This configuration changed. Reload the campaign before continuing.");
  return campaign;
}

export async function listDiscoveryCampaigns(page = 1) {
  const pageSize = 25;
  const [rows, counts] = await Promise.all([
    db.select().from(campaigns).where(inOrg(campaigns))
      .orderBy(desc(campaigns.updatedAt), desc(campaigns.id)).limit(pageSize).offset((page - 1) * pageSize),
    db.select({ status: campaigns.approvalStatus, total: count() }).from(campaigns).where(inOrg(campaigns)).groupBy(campaigns.approvalStatus),
  ]);
  const metrics = { draft: 0, awaiting_approval: 0, approved: 0 };
  for (const { status, total } of counts) metrics[status] = total;
  return { rows, metrics, page, pageSize, total: Object.values(metrics).reduce((sum, total) => sum + total, 0) };
}

export async function getDiscoveryCampaign(id: string) {
  const [row] = await db.select({ campaign: campaigns, config: versions.config }).from(campaigns)
    .innerJoin(versions, and(eq(versions.organizationId, campaigns.organizationId),
      eq(versions.campaignId, campaigns.id), eq(versions.revision, campaigns.revision)))
    .where(campaignScope(id));
  if (!row) throw new DiscoveryError("Discovery campaign unavailable.", 404);
  const history = await db.select({ revision: versions.revision, createdAt: versions.createdAt, config: versions.config })
    .from(versions).where(and(inOrg(versions), eq(versions.campaignId, id))).orderBy(desc(versions.revision)).limit(20);
  return { ...row, history, issues: configurationIssues(row.config) };
}

export async function createDiscoveryCampaign(config: DiscoveryConfig, actor: string) {
  const organizationId = currentOrganizationId();
  return db.transaction(async (tx) => {
    const [campaign] = await tx.insert(campaigns).values({ organizationId, method: config.method, name: config.name }).returning();
    await tx.insert(versions).values({ organizationId, campaignId: campaign.id, revision: 1, config, createdBy: actor });
    return campaign;
  });
}

export async function saveDiscoveryConfiguration(id: string, revision: number, config: DiscoveryConfig, actor: string) {
  return db.transaction(async (tx) => {
    const campaign = await lockedCampaign(tx, id, revision);
    const [active] = await tx.execute(sql`SELECT 1 FROM discovery_executions WHERE organization_id = ${campaign.organizationId}
      AND campaign_id = ${id} AND status NOT IN ('completed', 'cancelled') LIMIT 1`);
    if (active) throw new DiscoveryError("Complete or cancel the current execution before editing the configuration.");
    if (config.method !== campaign.method) throw new DiscoveryError("Create a separate campaign to use a different discovery method.");
    const next = revision + 1;
    await tx.insert(versions).values({ organizationId: campaign.organizationId, campaignId: id, revision: next, config, createdBy: actor });
    const [updated] = await tx.update(campaigns).set({ name: config.name, revision: next, approvalStatus: "draft",
      approvedRevision: null, approvedBy: null, approvedAt: null, updatedAt: new Date(),
    }).where(campaignScope(id)).returning();
    return updated;
  });
}

export async function reviewDiscoveryConfiguration(id: string, revision: number, action: "review" | "approve", actor: string) {
  return db.transaction(async (tx) => {
    const campaign = await lockedCampaign(tx, id, revision);
    if (action === "approve" && campaign.approvalStatus === "approved") return campaign;
    if (action === "review" && campaign.approvalStatus === "awaiting_approval") return campaign;
    if (campaign.approvalStatus !== (action === "review" ? "draft" : "awaiting_approval")) {
      throw new DiscoveryError("Submit the current draft for review before approving it.");
    }
    const [row] = await tx.select({ config: versions.config }).from(versions)
      .where(and(inOrg(versions), eq(versions.campaignId, id), eq(versions.revision, revision)));
    await lockDiscoveryMemory(tx);
    const issues = [...configurationIssues(row.config), ...await approvalMemoryIssues(tx, row.config)];
    if (issues.length) throw new DiscoveryError(issues.join(" "), 422);
    const now = new Date();
    // This transaction only records configuration approval. Execution is a separate stage.
    const [updated] = await tx.update(campaigns).set(action === "review"
      ? { approvalStatus: "awaiting_approval", updatedAt: now }
      : { approvalStatus: "approved", approvedRevision: revision, approvedAt: now, approvedBy: actor, updatedAt: now },
    ).where(campaignScope(id)).returning();
    if (action === "approve") await recordApprovedSearches(tx, id, revision, row.config);
    return updated;
  });
}

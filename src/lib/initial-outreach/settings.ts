import "server-only";

import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { ImportedLeadError } from "@/lib/imported-leads/errors";
import { outreachCampaigns } from "@/lib/outreach/schema";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import type { SendingMode } from "./content";
import { initialOutreachSettings as settings } from "./schema";

const scopeFor = (campaignId: string | null) => campaignId ? `campaign:${campaignId}` : "workspace";

export const getInitialCampaign = async (id: string) => {
  const [result] = await db.select({
    id: outreachCampaigns.id, name: outreachCampaigns.name,
    status: outreachCampaigns.status, intelligence: outreachCampaigns.intelligence, emailitMailboxId: outreachCampaigns.emailitMailboxId, mailboxIds: outreachCampaigns.mailboxIds,
  }).from(outreachCampaigns).where(and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, id)));
  if (!result) throw new ImportedLeadError("That email campaign is unavailable.", 404);
  if (result.intelligence) throw new ImportedLeadError("Use the campaign personalization workflow for this campaign.", 409);
  return result;
};

export async function initialSendingSettings() {
  const [campaigns, modes] = await Promise.all([
    db.select({ id: outreachCampaigns.id, name: outreachCampaigns.name, status: outreachCampaigns.status })
      .from(outreachCampaigns).where(and(inOrg(outreachCampaigns), isNull(outreachCampaigns.intelligence))).orderBy(outreachCampaigns.name),
    db.select({ scope: settings.scope, mode: settings.mode }).from(settings).where(inOrg(settings)),
  ]);
  const map = new Map(modes.map(({ scope, mode }) => [scope, mode]));
  const mode = map.get("workspace") ?? "manual";
  return { mode, campaigns: campaigns.map((item) => ({ ...item, override: map.get(scopeFor(item.id)) ?? null })) };
}

export async function initialSendingMode(campaignId: string | null) {
  const scopes = await db.select({ scope: settings.scope, mode: settings.mode }).from(settings)
    .where(and(inOrg(settings), inArray(settings.scope, ["workspace", scopeFor(campaignId)])));
  return scopes.find((item) => item.scope === scopeFor(campaignId))?.mode
    ?? scopes.find((item) => item.scope === "workspace")?.mode ?? "manual";
}

export async function saveInitialSendingMode(campaignId: string | null, mode: SendingMode | "inherit") {
  if (campaignId) await getInitialCampaign(campaignId);
  if (!campaignId && mode === "inherit") throw new ImportedLeadError("Select a workspace default.");
  const scope = scopeFor(campaignId);
  if (mode === "inherit") await db.delete(settings).where(and(inOrg(settings), eq(settings.scope, scope)));
  else await db.insert(settings).values({ organizationId: currentOrganizationId(), scope, mode }).onConflictDoUpdate({
    target: [settings.organizationId, settings.scope], set: { mode },
  });
  return initialSendingSettings();
}

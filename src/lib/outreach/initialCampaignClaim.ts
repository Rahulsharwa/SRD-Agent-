import "server-only";

import { sql } from "drizzle-orm";
import type { InitialStatus } from "@/lib/initial-outreach/schema";
import type { db } from "@/lib/db";

export const initialCampaignClaimStatuses: InitialStatus[] = ["sending", "accepted", "delivered", "bounced", "uncertain", "failed"];

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function lockInitialCampaignRecipient(tx: Transaction, campaignId: string, email: string) {
  const key = `initial-campaign:${campaignId}:${email.trim().toLowerCase()}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

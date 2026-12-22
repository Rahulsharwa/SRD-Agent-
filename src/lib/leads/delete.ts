import "server-only";

import { and, eq } from "drizzle-orm";
import { crmReferrals } from "@/lib/crm/schema";
import { db } from "@/lib/db";
import { companies, people } from "@/lib/leads/schema";
import { inOrg } from "@/lib/tenancy/scope";
import { whatsappCampaignLeads, whatsappChats } from "@/lib/retired/whatsapp";

export async function deleteLeadRecord(entity: "people" | "companies", id: string): Promise<"deleted" | "missing" | "linked"> {
  try {
    return await db.transaction(async (tx) => {
      // Lock before checking relations that would otherwise cascade or detach.
      if (entity === "people") {
        const scope = and(inOrg(people), eq(people.id, id));
        const [person] = await tx.select({ id: people.id }).from(people).where(scope).for("update");
        if (person) {
          const [campaign] = await tx.select({ id: whatsappCampaignLeads.id }).from(whatsappCampaignLeads).where(eq(whatsappCampaignLeads.personId, id)).limit(1);
          const [chat] = await tx.select({ id: whatsappChats.id }).from(whatsappChats).where(eq(whatsappChats.personId, id)).limit(1);
          const [referral] = await tx.select({ id: crmReferrals.id }).from(crmReferrals).where(eq(crmReferrals.referredPersonId, id)).limit(1);
          if (campaign || chat || referral) return "linked";
          await tx.delete(people).where(scope);
          return "deleted";
        }
      } else {
        const scope = and(inOrg(companies), eq(companies.id, id));
        const [company] = await tx.select({ id: companies.id }).from(companies).where(scope).for("update");
        if (company) {
          const [contact] = await tx.select({ id: people.id }).from(people).where(eq(people.companyId, id)).limit(1);
          if (contact) return "linked";
          await tx.delete(companies).where(scope);
          return "deleted";
        }
      }
      return "missing";
    });
  } catch (error) {
    const dbError = error as { code?: string; cause?: { code?: string } } | null;
    const code = dbError?.code ?? dbError?.cause?.code;
    if (code === "23001" || code === "23503") return "linked";
    throw error;
  }
}

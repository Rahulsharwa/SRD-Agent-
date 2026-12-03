import "server-only";

import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { baserowConnection, withCrmWrite } from "@/lib/imported-leads/baserow";
import { people } from "@/lib/leads/schema";
import { inOrg } from "@/lib/tenancy/scope";
import { outreachCampaigns, outreachEmails, outreachLeads } from "../schema";
import { IntelligenceError } from "./errors";

const source = z.object({ rowId: z.number().int().positive(), tableRef: z.string() });
export async function syncCampaignLeadToBaserow(campaignId: string, leadId: string) {
  const [row] = await db.select({ email: people.email, raw: people.raw, personId: people.id })
    .from(outreachLeads).innerJoin(outreachCampaigns, and(inOrg(outreachCampaigns), eq(outreachLeads.campaignId, outreachCampaigns.id)))
    .innerJoin(people, and(inOrg(people), eq(outreachLeads.personId, people.id)))
    .where(and(eq(outreachLeads.campaignId, campaignId), eq(outreachLeads.id, leadId)));
  const ref = source.safeParse(row?.raw.campaignBaserow);
  if (!ref.success) return { synced: false };
  const connection = await baserowConnection();
  if (connection.tableRef !== ref.data.tableRef) throw new IntelligenceError("The source Baserow table changed.");
  await withCrmWrite(connection, async () => {
    const contact = await connection.row(ref.data.rowId);
    if (!row.email || contact.fields.Email?.trim().toLowerCase() !== row.email.trim().toLowerCase()) {
      throw new IntelligenceError("The Baserow email changed. Verify the source before syncing.");
    }
    const fields = await connection.fields();
    if (!fields.some((field) => field.name === "Campaign Outreach History" && field.type === "long_text")) {
      throw new IntelligenceError("Add the Campaign Outreach History long text field in Baserow.");
    }
    const enrollments = await db.select({ id: outreachLeads.id, campaign: outreachCampaigns.name, campaignId: outreachCampaigns.id,
      status: outreachLeads.sequenceStatus, currentStep: outreachLeads.currentStep, nextSendAt: outreachLeads.nextSendAt })
      .from(outreachLeads).innerJoin(outreachCampaigns, and(inOrg(outreachCampaigns), eq(outreachLeads.campaignId, outreachCampaigns.id)))
      .where(eq(outreachLeads.personId, row.personId)).orderBy(desc(outreachLeads.updatedAt)).limit(25);
    const history = await Promise.all(enrollments.map(async (item) => ({
      ...item, emails: await db.select({ id: outreachEmails.id, status: outreachEmails.status, subject: outreachEmails.subject,
        step: outreachEmails.stepNumber, sentAt: outreachEmails.sentAt }).from(outreachEmails).where(eq(outreachEmails.leadId, item.id))
        .orderBy(desc(outreachEmails.stepNumber)).limit(8),
    })));
    await connection.updateCampaignHistory(ref.data.rowId, JSON.stringify(history));
  });
  return { synced: true };
}

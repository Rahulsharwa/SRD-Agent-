import "server-only";

import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { outreachEmails, outreachLeads } from "@/lib/outreach/schema";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import { safeMessage } from "@/lib/social/redact";
import { emailEngagement, emailEvents, type EmailEventType } from "./schema";
import { organizationTimeZone, refreshCampaignDays } from "./metrics.server";
import { affectedDays, earlier } from "./rules";

/**
 * One provider event about one of our emails (plan §3.7). In one transaction:
 * the event is stored once (a redelivery is a no-op), the email's engagement
 * "first … at" moves only earlier (LEAST), and when that changes a day's
 * count — newly set, or moved to an earlier day by a late event — the days
 * involved are recomputed from the sources, the old one and the new one.
 */
export type EmailEventInput = {
  emailId: string;
  provider: string;
  providerEventId: string;
  type: EmailEventType;
  occurredAt: Date;
  machine?: boolean;
  metadata?: Record<string, unknown>;
};

const FIRST: Partial<Record<EmailEventType, "firstDeliveredAt" | "firstOpenedAt" | "firstClickedAt" | "firstRepliedAt">> = {
  delivered: "firstDeliveredAt", opened: "firstOpenedAt", clicked: "firstClickedAt", replied: "firstRepliedAt",
};

export async function recordEmailEvent(input: EmailEventInput): Promise<{ recorded: boolean; days: string[] }> {
  const org = currentOrganizationId();
  const timeZone = await organizationTimeZone();
  return db.transaction(async (tx) => {
    const [email] = await tx.select({ id: outreachEmails.id, campaignId: outreachLeads.campaignId }).from(outreachEmails)
      .innerJoin(outreachLeads, eq(outreachLeads.id, outreachEmails.leadId))
      .where(and(eq(outreachEmails.id, input.emailId), sql`exists (select 1 from outreach_campaigns c where c.id = ${outreachLeads.campaignId} and c.organization_id = ${org})`));
    if (!email) return { recorded: false, days: [] };
    const [event] = await tx.insert(emailEvents).values({
      organizationId: org, emailId: email.id, campaignId: email.campaignId, provider: input.provider, providerEventId: input.providerEventId.slice(0, 250),
      type: input.type, occurredAt: input.occurredAt, machine: input.machine ?? false, metadata: input.metadata ?? {},
    }).onConflictDoNothing().returning({ id: emailEvents.id });
    if (!event) return { recorded: false, days: [] };

    await tx.insert(emailEngagement).values({ organizationId: org, emailId: email.id, campaignId: email.campaignId }).onConflictDoNothing();
    const [before] = await tx.select().from(emailEngagement).where(eq(emailEngagement.emailId, email.id)).for("update");
    const field = FIRST[input.type];
    const patch: Partial<typeof emailEngagement.$inferInsert> = { updatedAt: new Date() };
    let days: string[] = [];
    if (field) {
      const after = earlier(before[field], input.occurredAt);
      patch[field] = after;
      days = affectedDays(before[field], after, timeZone);
    }
    if (input.type === "opened") { patch.openCount = before.openCount + 1; if (input.machine) patch.machineOpenCount = before.machineOpenCount + 1; }
    if (input.type === "clicked") patch.clickCount = before.clickCount + 1;
    // A bounce counts on its first event; a later but earlier one moves it like a "first … at".
    if (input.type === "bounced") {
      const [first] = await tx.execute<{ before: Date | null }>(sql`
        select min(occurred_at) as before from email_events where organization_id = ${org} and email_id = ${email.id} and type = 'bounced' and id <> ${event.id}`);
      const previous = first?.before ? new Date(first.before) : null;
      days = affectedDays(previous, earlier(previous, input.occurredAt), timeZone);
    }
    await tx.update(emailEngagement).set(patch).where(eq(emailEngagement.emailId, email.id));
    for (const day of days) await refreshCampaignDays(tx, { from: day, to: day, timeZone, campaignIds: [email.campaignId] });
    return { recorded: true, days };
  });
}

/** For callers on a send path: analytics never break sending. Failures are logged and dropped. */
export async function recordEmailEventSafely(input: EmailEventInput): Promise<void> {
  try {
    await recordEmailEvent(input);
  } catch (error) {
    console.error(`[analytics] email event ${input.type} for ${input.emailId} not recorded: ${safeMessage(error instanceof Error ? error.message : String(error))}`);
  }
}

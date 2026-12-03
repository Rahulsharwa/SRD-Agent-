import "server-only";

import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { outreachCampaigns, outreachLeads } from "@/lib/outreach/schema";
import { inOrg } from "@/lib/tenancy/scope";
import { calendlyTypes, SchedulingError } from "./adapters";
import { schedulingSettings } from "./settings";
import type { CampaignScheduling } from "./policy";

export async function saveCampaignScheduling(id: string, input: { eventType: string; bookingMode?: CampaignScheduling["bookingMode"]; conferencing?: CampaignScheduling["conferencing"] }) {
  const { config, credentials } = await schedulingSettings();
  const scheduling: CampaignScheduling = { bookingMode: input.bookingMode, conferencing: input.conferencing };
  if (input.eventType) {
    if (!config.calendlyConnected) throw new SchedulingError("Connect Calendly before selecting an event type.");
    const type = (await calendlyTypes(credentials.token)).find((item) => item.uri === input.eventType);
    if (!type || new URL(type.scheduling_url).origin !== "https://calendly.com") throw new SchedulingError("Choose an active Calendly event type.");
    scheduling.calendly = { uri: type.uri, name: type.name, duration: type.duration, bookingUrl: type.scheduling_url };
  }
  const [updated] = await db.update(outreachCampaigns).set({ scheduling, updatedAt: new Date() })
    .where(and(inOrg(outreachCampaigns), eq(outreachCampaigns.id, id))).returning({ scheduling: outreachCampaigns.scheduling });
  if (!updated) throw new SchedulingError("Campaign unavailable.", 404);
  return updated.scheduling;
}

export async function enrollmentScheduling(enrollmentId: string | null | undefined, base: Awaited<ReturnType<typeof schedulingSettings>>) {
  if (!enrollmentId) return base;
  const [row] = await db.select({ scheduling: outreachCampaigns.scheduling }).from(outreachCampaigns)
    .innerJoin(outreachLeads, eq(outreachLeads.campaignId, outreachCampaigns.id))
    .where(and(inOrg(outreachCampaigns), eq(outreachLeads.id, enrollmentId)));
  const override = row?.scheduling;
  if (!override) return base;
  const { calendly } = override;
  const config = { ...base.config, bookingMode: override.bookingMode ?? base.config.bookingMode,
    conferencing: override.conferencing ?? base.config.conferencing };
  if (base.provider === "calendly" && calendly) {
    Object.assign(config, { eventType: calendly.uri, eventName: calendly.name, eventDuration: calendly.duration, bookingUrl: calendly.bookingUrl });
  }
  return { ...base, config };
}

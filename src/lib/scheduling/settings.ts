import "server-only";

import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { randomBytes } from "node:crypto";
import { db } from "@/lib/db";
import { gridProviders, gridProviderCredentials } from "@/lib/grid/schema";
import { encryptIntegrationCredentials, decryptIntegrationCredentials } from "@/lib/integrations/credentials";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { calendlyTypes, googleSlots, SchedulingError } from "./adapters";
import { operatingModes, resolveProvider } from "./policy";

export const settingsInput = z.object({
  mode: z.enum(["independent", "workspace", "hybrid"]),
  outbound: z.enum(["emailit", "gmail"]), inbound: z.enum(["emailit", "gmail"]),
  crm: z.enum(["baserow", "internal"]), conferencing: z.enum(["zoom", "meet", "teams", "provider"]),
  gmailInbound: z.union([z.email(), z.literal("")]).default(""),
  eventType: z.string().max(300), googleHost: z.union([z.email(), z.literal("")]),
  bookingMode: z.enum(["manual", "automatic", "link"]), duration: z.number().int().min(10).max(120),
  calendlyAction: z.enum(["keep", "connect", "disconnect"]).default("keep"),
  token: z.string().trim().max(4096).optional(),
});

const key = "workspace-meeting-scheduling";
const filter = () => and(inOrg(gridProviders), eq(gridProviders.key, key));
const defaults = { mode: "independent", ...operatingModes.independent, eventType: "", googleHost: "", gmailInbound: "",
  bookingMode: "manual", duration: 30, calendlyConnected: false, googleAuthorized: false, bookingUrl: null,
  eventName: null, eventDuration: null, webhookUri: null, verifiedAt: null } as const;
type Configuration = Omit<z.infer<typeof settingsInput>, "token" | "calendlyAction"> & {
  calendlyConnected: boolean; googleAuthorized: boolean; bookingUrl: string | null; eventName: string | null;
  eventDuration: number | null; webhookUri: string | null; verifiedAt: string | null;
};

export async function schedulingSettings() {
  const [row] = await db.select({ config: gridProviders.config, encrypted: gridProviderCredentials.encryptedPayload })
    .from(gridProviders).leftJoin(gridProviderCredentials, eq(gridProviderCredentials.providerId, gridProviders.id)).where(filter());
  const config = { ...defaults, ...row?.config } as Configuration;
  return { config, provider: resolveProvider(config.calendlyConnected, config.googleAuthorized),
    credentials: row?.encrypted ? decryptIntegrationCredentials(row.encrypted) : {} as Record<string, string> };
}

export async function saveSchedulingSettings(input: z.infer<typeof settingsInput>) {
  const { token, calendlyAction, ...fields } = input;
  const previous = await schedulingSettings();
  const { credentials } = previous;
  const old = previous.config;
  let config = { ...old, ...fields, gmailInbound: fields.gmailInbound.toLowerCase() };
  if (fields.outbound === "emailit" && fields.inbound === "gmail") {
    const { gmailInboundAddress } = await import("./emailRouting");
    await gmailInboundAddress(fields.gmailInbound);
  }
  if (calendlyAction === "disconnect") {
    config = { ...config, calendlyConnected: false, eventType: "", eventName: null, eventDuration: null, bookingUrl: null };
  } else if (calendlyAction === "connect" || fields.eventType !== old.eventType) {
    if (!token && !credentials.token) throw new SchedulingError("Enter a Calendly personal access token.");
    const types = await calendlyTypes(token || credentials.token);
    const event = fields.eventType ? types.find((item) => item.uri === fields.eventType) : types[0];
    if (!event) throw new SchedulingError("Select an active Calendly event type.");
    const bookingUrl = new URL(event.scheduling_url);
    if (bookingUrl.origin !== "https://calendly.com") throw new SchedulingError("Calendly returned an invalid booking link.");
    credentials.token = token || credentials.token;
    credentials.signingKey ||= randomBytes(32).toString("hex");
    config = { ...config, calendlyConnected: true, eventType: event.uri, eventName: event.name, eventDuration: event.duration,
      bookingUrl: bookingUrl.href, verifiedAt: new Date().toISOString() };
  }
  if (fields.googleHost && (fields.googleHost !== old.googleHost || !old.googleAuthorized)) {
    const now = Date.now();
    await googleSlots(fields.googleHost, new Date(now).toISOString(), new Date(now + 3600000).toISOString(), 1800000);
    config.googleAuthorized = true;
  } else if (!fields.googleHost) {
    config.googleAuthorized = false;
  }
  credentials.confirmationKey ||= randomBytes(32).toString("hex");
  await db.transaction(async (tx) => {
    const [row] = await tx.insert(gridProviders).values({ organizationId: currentOrganizationId(), key, name: "Meeting scheduling", config, enabled: false })
      .onConflictDoUpdate({ target: [gridProviders.organizationId, gridProviders.key], set: { config, updatedAt: new Date() } })
      .returning({ id: gridProviders.id });
    const encryptedPayload = encryptIntegrationCredentials(credentials);
    await tx.insert(gridProviderCredentials).values({ providerId: row.id, encryptedPayload })
      .onConflictDoUpdate({ target: [gridProviderCredentials.providerId], set: { encryptedPayload, updatedAt: new Date() } });
  });
  return { config, provider: resolveProvider(config.calendlyConnected, config.googleAuthorized) };
}

export async function recordCalendlyWebhook(uri: string) {
  await db.update(gridProviders).set({
    config: sql`${gridProviders.config} || ${JSON.stringify({ webhookUri: uri })}::jsonb`,
    updatedAt: new Date(),
  }).where(filter());
}

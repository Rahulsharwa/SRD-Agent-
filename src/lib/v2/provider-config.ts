import "server-only";

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { gridProviderCredentials, gridProviders } from "@/lib/grid/schema";
import { decryptIntegrationCredentials, encryptIntegrationCredentials } from "@/lib/integrations/credentials";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { baserowOrigin, checkProvider, listBaserowTables, ProviderCheckError } from "./provider-checks";
import { PROVIDERS, type ConnectionCheck, type ProviderKey, type ProviderStatus } from "./providers";

type StoredConfig = Omit<ProviderStatus, "configured" | "key"> & { revision: string; v2Provider: ProviderKey };

const keyFor = (key: ProviderKey) => `v2-provider-${key}`;
const rowFor = (key: ProviderKey) => and(inOrg(gridProviders), eq(gridProviders.key, keyFor(key)));

const providerInput = z.object({
  secret: z.string().trim().max(4096).regex(/^[^\r\n]*$/).default(""),
  values: z.record(z.string(), z.string().trim().max(5000)),
});
const emailitSettings = z.object({
  senderEmail: z.email(), senderName: z.string().max(128),
  replyTo: z.union([z.literal(""), z.email()]),
  trackOpens: z.enum(["true", "false"]), trackClicks: z.enum(["true", "false"]),
});
const baserowSettings = z.object({
  origin: z.string().min(1), workspace: z.string().max(128),
  databaseId: z.string().regex(/^(?:[1-9][0-9]{0,11})?$/),
  tableId: z.string().regex(/^(?:[1-9][0-9]{0,11})?$/),
});

function actorConfiguration(values: Record<string, string>): Record<string, string> {
  const { actorId = "", actorInput = "", actorOutput = "", approvedHosts = "" } = values;
  if (!actorId) return {};
  const mapping = z.object({
    url: z.string().min(1).max(128), text: z.string().min(1).max(128),
    name: z.string().min(1).max(128).optional(), company: z.string().min(1).max(128).optional(),
    position: z.string().min(1).max(128).optional(), linkedin: z.string().min(1).max(128).optional(),
  }).strict();
  try {
    if (!/^[a-z0-9_~-]{1,150}$/i.test(actorId)) throw new Error();
    const input = JSON.parse(actorInput);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error();
    const output = mapping.parse(JSON.parse(actorOutput));
    const hosts = approvedHosts.split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
    if (hosts.some((host) => !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host))) throw new Error();
    return { actorId, actorInput: JSON.stringify(input), actorOutput: JSON.stringify(output), approvedHosts: hosts.join(", ") };
  } catch {
    throw new ProviderCheckError("Enter a valid actor ID, JSON input and output mappings, and approved website hostnames.");
  }
}

function settingsFor(key: ProviderKey, values: Record<string, string>): Record<string, string> {
  if (key === "emailit") {
    const result = emailitSettings.safeParse(values);
    if (!result.success) throw new ProviderCheckError("Enter a valid sender email and reply-to address.");
    return result.data;
  }
  if (key === "baserow") {
    const result = baserowSettings.safeParse(values);
    if (!result.success || Boolean(result.data.tableId) !== Boolean(result.data.databaseId)) {
      throw new ProviderCheckError("Select both a database and a table, or leave both empty.");
    }
    return { ...result.data, origin: baserowOrigin(result.data.origin) };
  }
  if (key === "apify") return actorConfiguration(values);
  return {};
}

const defaults = {
  emailit: { senderEmail: "", senderName: "", replyTo: "", trackOpens: "false", trackClicks: "false" },
  baserow: { origin: process.env.BASEROW_LOCAL_ORIGIN?.trim() || "https://api.baserow.io", workspace: "", databaseId: "", tableId: "" },
};

function toStatus(key: ProviderKey, config?: StoredConfig): ProviderStatus {
  return {
    key,
    configured: Boolean(config),
    values: config?.values ?? (key === "baserow" || key === "emailit" ? defaults[key] : {}),
    lastSuccess: config?.lastSuccess ?? null,
    check: config?.check ?? null,
    senderCheck: config?.senderCheck ?? null,
  };
}

export async function providerStatus(key: ProviderKey) {
  const [row] = await db.select({ config: gridProviders.config }).from(gridProviders).where(rowFor(key));
  return toStatus(key, row?.config as StoredConfig | undefined);
}

async function findConfig(key: ProviderKey) {
  const [row] = await db.select({
    id: gridProviders.id, config: gridProviders.config, encryptedPayload: gridProviderCredentials.encryptedPayload,
  }).from(gridProviders).innerJoin(gridProviderCredentials, eq(gridProviders.id, gridProviderCredentials.providerId))
    .where(rowFor(key));
  return row ? { ...row, config: row.config as StoredConfig, secret: decryptIntegrationCredentials(row.encryptedPayload).secret } : null;
}

async function loadConfig(key: ProviderKey) {
  const row = await findConfig(key);
  if (!row) throw new ProviderCheckError("Save the configuration before testing the connection.");
  return row;
}

export async function saveProvider(key: ProviderKey, body: unknown) {
  const parsed = providerInput.safeParse(body);
  if (!parsed.success) throw new ProviderCheckError("Check the configuration fields and try again.");
  const { secret, values } = parsed.data;
  const config: StoredConfig = {
    v2Provider: key, revision: randomUUID(), values: settingsFor(key, values),
    lastSuccess: null, check: null, senderCheck: null,
  };

  await db.transaction(async (tx) => {
    const [row] = await tx.insert(gridProviders).values({
      organizationId: currentOrganizationId(), key: keyFor(key), name: PROVIDERS[key].name, config, enabled: false,
    }).onConflictDoUpdate({
      target: [gridProviders.organizationId, gridProviders.key], set: { config, updatedAt: new Date() },
    }).returning({ id: gridProviders.id });

    if (!secret) {
      const [existing] = await tx.select({ id: gridProviderCredentials.id }).from(gridProviderCredentials)
        .where(eq(gridProviderCredentials.providerId, row.id));
      if (!existing) throw new ProviderCheckError(`${PROVIDERS[key].secretLabel} is required.`);
      return;
    }

    const encryptedPayload = encryptIntegrationCredentials({ secret });
    await tx.insert(gridProviderCredentials).values({ providerId: row.id, encryptedPayload }).onConflictDoUpdate({
      target: gridProviderCredentials.providerId, set: { encryptedPayload, updatedAt: new Date() },
    });
  });
  return toStatus(key, config);
}

export async function disconnectProvider(key: ProviderKey) {
  await db.delete(gridProviders).where(rowFor(key));
  return toStatus(key);
}

export async function loadProviderConnection(key: ProviderKey) {
  const stored = await findConfig(key);
  return stored ? { values: stored.config.values, secret: stored.secret } : null;
}

export async function readBaserowTables() {
  const { config, secret } = await loadConfig("baserow");
  return listBaserowTables(config.values.origin, secret);
}

export async function testProvider(key: ProviderKey, sender: boolean) {
  const { config, secret } = await loadConfig(key);
  const checkedAt = new Date().toISOString();
  let check: ConnectionCheck;
  try {
    const { message, status } = await checkProvider(key, secret, config.values, sender);
    check = { ok: true, message, httpStatus: status, checkedAt };
  } catch (error) {
    if (!(error instanceof ProviderCheckError)) throw error;
    check = { ok: false, message: error.message, httpStatus: error.status, checkedAt };
  }

  // A retest can finish after a replacement key was saved. Update only the
  // saved revision we used, and leave the other check's status untouched.
  const patch = sender ? { senderCheck: check } : { check, ...(check.ok ? { lastSuccess: checkedAt } : {}) };
  const [updated] = await db.update(gridProviders).set({
    config: sql`${gridProviders.config} || ${JSON.stringify(patch)}::jsonb`,
  }).where(and(rowFor(key), sql`${gridProviders.config}->>'revision' = ${config.revision}`)).returning({ config: gridProviders.config });
  if (!updated) throw new ProviderCheckError("The configuration changed during the test. Run it again.");
  return toStatus(key, updated.config as StoredConfig);
}

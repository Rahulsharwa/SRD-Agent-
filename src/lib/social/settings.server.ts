import "server-only";

import { randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { gridProviderCredentials, gridProviders } from "@/lib/grid/schema";
import { decryptIntegrationCredentials, encryptIntegrationCredentials } from "@/lib/integrations/credentials";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { BaserowError, socialBaserow, socialBaserowOrigin, type BaserowAuth, type SocialBaserow } from "./baserow";
import { DEFAULT_SCHEDULE, type ScheduleSettings } from "./contract";
import { DEFAULT_MAPPING, mapRow, parseMapping, validateMapping, type FieldMapping, type MappingCheck } from "./mapping";
import { EMPTY_ROW_FILTER, parseRowFilterInput, readStoredRowFilter, RowFilterError, unknownFilterFields, type RowFilter } from "./rowFilter";
import { maskSecret, safeMessage } from "./redact";
import { normalizeSlots, parseSchedule, validTimeZone } from "./schedule";
import { socialSettings } from "./schema";
import { zernioClient, ZernioError, type FetchLike, type ZernioClient } from "./zernio";

/**
 * Social Media settings, per organization.
 *
 * Credentials live where every AgentSDR integration's do: one grid_providers
 * row per connection (keys `social-baserow`, `social-zernio`, marked
 * `socialIntegration` in config so no other listing picks them up), the
 * secret encrypted in grid_provider_credentials with
 * INTEGRATION_CREDENTIALS_KEY. Nothing secret is ever returned: the browser
 * gets a masked hint ("sk_…4f2a") and whether a value is set.
 *
 * Everything else (table, mapping, schedule, Zernio profile) is in
 * social_settings.
 */

type Connection = "baserow" | "zernio";
const rowKey = (connection: Connection) => `social-${connection}`;
const rowFilter = (connection: Connection) => and(inOrg(gridProviders), eq(gridProviders.key, rowKey(connection)));

type CheckResult = { ok: boolean; message: string; checkedAt: string };
type StoredConfig = {
  socialIntegration: Connection;
  values: Record<string, string>;
  hints: Record<string, string | null>;
  check: CheckResult | null;
};

export type ConnectionStatus = {
  connected: boolean;
  values: Record<string, string>;
  hints: Record<string, string | null>;
  check: CheckResult | null;
};

async function readConnection(connection: Connection): Promise<{ config: StoredConfig; secrets: Record<string, string> } | null> {
  const [row] = await db
    .select({ config: gridProviders.config, encrypted: gridProviderCredentials.encryptedPayload })
    .from(gridProviders)
    .leftJoin(gridProviderCredentials, eq(gridProviderCredentials.providerId, gridProviders.id))
    .where(rowFilter(connection))
    .limit(1);
  if (!row?.encrypted) return null;
  return { config: row.config as StoredConfig, secrets: decryptIntegrationCredentials(row.encrypted) };
}

export async function connectionStatus(connection: Connection): Promise<ConnectionStatus> {
  const stored = await readConnection(connection);
  return stored
    ? { connected: true, values: stored.config.values, hints: stored.config.hints, check: stored.config.check }
    : { connected: false, values: connection === "baserow" ? { origin: "https://api.baserow.io" } : {}, hints: {}, check: null };
}

/** Whether a connection is saved (no decryption, no provider call). */
export async function isConnected(connection: Connection): Promise<boolean> {
  const [row] = await db.select({ id: gridProviders.id }).from(gridProviders).where(rowFilter(connection)).limit(1);
  return Boolean(row);
}

async function writeConnection(connection: Connection, config: StoredConfig, secrets: Record<string, string>) {
  const encryptedPayload = encryptIntegrationCredentials(secrets);
  await db.transaction(async (tx) => {
    const [row] = await tx.insert(gridProviders).values({
      organizationId: currentOrganizationId(), key: rowKey(connection), name: `Social Media ${connection === "baserow" ? "Baserow" : "Zernio"}`, config, enabled: true,
    }).onConflictDoUpdate({
      target: [gridProviders.organizationId, gridProviders.key], set: { config, enabled: true, updatedAt: new Date() },
    }).returning({ id: gridProviders.id });
    await tx.insert(gridProviderCredentials).values({ providerId: row.id, encryptedPayload }).onConflictDoUpdate({
      target: gridProviderCredentials.providerId, set: { encryptedPayload, updatedAt: new Date() },
    });
  });
}

async function storeCheck(connection: Connection, check: CheckResult) {
  await db.update(gridProviders)
    .set({ config: sql`${gridProviders.config} || ${JSON.stringify({ check })}::jsonb`, updatedAt: new Date() })
    .where(rowFilter(connection));
}

export async function disconnectConnection(connection: Connection) {
  await db.delete(gridProviders).where(rowFilter(connection));
  if (connection === "baserow") {
    await db.update(socialSettings).set({ writesEnabled: false, updatedAt: new Date() }).where(inOrg(socialSettings));
  }
}

/* ------------------------------------------------------------------ Baserow */

export class SocialSettingsError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "SocialSettingsError";
  }
}

export type BaserowAuthMethod = "token" | "password";

/**
 * Saves the Baserow connection after a read-only check (token check or
 * sign-in, then the table listing). Like n8n's two Baserow credentials:
 * a database token, or the account's email and password. A blank secret
 * keeps the saved one when the method is unchanged.
 */
export async function saveBaserowConnection(
  input: { origin?: unknown; authMethod?: unknown; token?: unknown; email?: unknown; password?: unknown },
  fetchImpl?: FetchLike,
): Promise<ConnectionStatus> {
  const origin = (() => {
    try {
      return socialBaserowOrigin(String(input.origin ?? ""));
    } catch (error) {
      throw new SocialSettingsError(error instanceof Error ? error.message : "Enter a valid Baserow URL.");
    }
  })();
  const method: BaserowAuthMethod = input.authMethod === "password" ? "password" : "token";
  const existing = await readConnection("baserow");
  const sameMethod = (existing?.config.values.authMethod ?? "token") === method;

  let auth: BaserowAuth;
  let values: Record<string, string>;
  let hints: Record<string, string | null>;
  let secrets: Record<string, string>;
  if (method === "token") {
    const token = String(input.token ?? "").trim() || (sameMethod ? existing?.secrets.token : "") || "";
    if (!token) throw new SocialSettingsError("Enter the Baserow database token.");
    if (token.length > 512 || /\s/.test(token)) throw new SocialSettingsError("That does not look like a Baserow database token.");
    auth = { kind: "token", token };
    values = { origin, authMethod: "token" };
    hints = { token: maskSecret(token) };
    secrets = { token };
  } else {
    const email = String(input.email ?? "").trim();
    if (!email || email.length > 254 || /\s/.test(email)) throw new SocialSettingsError("Enter the Baserow username (the account's email).");
    const sameAccount = sameMethod && existing?.config.values.email === email;
    const password = String(input.password ?? "") || (sameAccount ? existing?.secrets.password : "") || "";
    if (!password) throw new SocialSettingsError("Enter the Baserow password.");
    if (password.length > 256) throw new SocialSettingsError("That password is too long.");
    auth = { kind: "password", email, password };
    values = { origin, authMethod: "password", email };
    hints = { password: "••••••••" };
    secrets = { email, password };
  }
  const check = await checkBaserow(socialBaserow(origin, auth, { fetch: fetchImpl }));
  if (!check.ok) throw new SocialSettingsError(check.message);
  await writeConnection("baserow", { socialIntegration: "baserow", values, hints, check }, secrets);
  return connectionStatus("baserow");
}

async function checkBaserow(client: SocialBaserow): Promise<CheckResult> {
  const checkedAt = new Date().toISOString();
  try {
    await client.checkToken();
    const tables = await client.tables();
    const databases = new Set(tables.map((t) => t.databaseId)).size;
    const who = client.authKind === "token" ? "The token" : "The account";
    return { ok: true, message: `Connected. ${who} can read ${tables.length} table${tables.length === 1 ? "" : "s"} in ${databases} database${databases === 1 ? "" : "s"}.`, checkedAt };
  } catch (error) {
    return { ok: false, message: error instanceof BaserowError ? error.message : "Could not reach Baserow.", checkedAt };
  }
}

export async function baserowClient(fetchImpl?: FetchLike): Promise<SocialBaserow | null> {
  const stored = await readConnection("baserow");
  if (!stored) return null;
  const auth: BaserowAuth = stored.config.values.authMethod === "password"
    ? { kind: "password", email: stored.secrets.email, password: stored.secrets.password }
    : { kind: "token", token: stored.secrets.token };
  return socialBaserow(stored.config.values.origin, auth, { fetch: fetchImpl });
}

/** Test connection: reads only (token, tables, and the selected table's fields). Never writes. */
export async function testBaserowConnection(fetchImpl?: FetchLike): Promise<CheckResult & { mapping?: MappingCheck }> {
  const client = await baserowClient(fetchImpl);
  if (!client) throw new SocialSettingsError("Save the Baserow connection first.", 409);
  const check = await checkBaserow(client);
  await storeCheck("baserow", check);
  if (!check.ok) return check;
  const settings = await loadSocialSettings();
  if (!settings.tableId) return { ...check, message: `${check.message} Choose the content table next.` };
  const mapping = await validateAndStoreMapping(settings.mapping, settings.tableId, client);
  return { ...check, mapping };
}

/* ------------------------------------------------------------------- Zernio */

export async function saveZernioConnection(input: { apiKey?: unknown; webhookSecret?: unknown }, fetchImpl?: FetchLike): Promise<ConnectionStatus> {
  const existing = await readConnection("zernio");
  const apiKey = String(input.apiKey ?? "").trim() || existing?.secrets.apiKey || "";
  if (!apiKey) throw new SocialSettingsError("Enter the Zernio API key.");
  if (!/^(sk|zrk)_[A-Za-z0-9]{16,}$/.test(apiKey)) throw new SocialSettingsError("A Zernio API key starts with sk_ (or zrk_ for a restricted key).");
  const givenSecret = String(input.webhookSecret ?? "").trim();
  const webhookSecret = givenSecret || existing?.secrets.webhookSecret || randomBytes(32).toString("hex");
  if (webhookSecret.length < 16) throw new SocialSettingsError("Use a webhook secret of at least 16 characters.");

  const check = await checkZernio(zernioClient(apiKey, { fetch: fetchImpl }), apiKey);
  if (!check.ok) throw new SocialSettingsError(check.message);
  await writeConnection("zernio", {
    socialIntegration: "zernio", values: {},
    hints: { apiKey: maskSecret(apiKey), webhookSecret: maskSecret(webhookSecret) },
    check,
  }, { apiKey, webhookSecret });
  return connectionStatus("zernio");
}

async function checkZernio(client: ZernioClient, apiKey: string): Promise<CheckResult> {
  const checkedAt = new Date().toISOString();
  try {
    const profiles = await client.listProfiles();
    return { ok: true, message: `Connected. ${profiles.length} Zernio profile${profiles.length === 1 ? "" : "s"} visible.`, checkedAt };
  } catch (error) {
    return { ok: false, message: error instanceof ZernioError ? error.message : safeMessage(error, [apiKey]), checkedAt };
  }
}

export async function zernioCredentials(): Promise<{ apiKey: string; webhookSecret: string } | null> {
  const stored = await readConnection("zernio");
  return stored ? { apiKey: stored.secrets.apiKey, webhookSecret: stored.secrets.webhookSecret } : null;
}

export async function zernioFor(fetchImpl?: FetchLike): Promise<ZernioClient | null> {
  const credentials = await zernioCredentials();
  return credentials ? zernioClient(credentials.apiKey, { fetch: fetchImpl }) : null;
}

/** Test connection: lists profiles only. */
export async function testZernioConnection(fetchImpl?: FetchLike): Promise<CheckResult> {
  const credentials = await zernioCredentials();
  if (!credentials) throw new SocialSettingsError("Save the Zernio API key first.", 409);
  const check = await checkZernio(zernioClient(credentials.apiKey, { fetch: fetchImpl }), credentials.apiKey);
  await storeCheck("zernio", check);
  return check;
}

/* -------------------------------------------------------- social_settings */

export type LoadedSettings = {
  tableId: number | null;
  mapping: FieldMapping;
  mappingCheck: (MappingCheck & { checkedAt: string }) | null;
  /** Which content rows to work with (filters + limit); EMPTY_ROW_FILTER = every row. */
  rowFilter: RowFilter;
  writesEnabled: boolean;
  schedule: ScheduleSettings;
  zernioProfileId: string | null;
};

export async function loadSocialSettings(): Promise<LoadedSettings> {
  const [row] = await db.select().from(socialSettings).where(inOrg(socialSettings)).limit(1);
  return {
    tableId: row?.baserowTableId ?? null,
    mapping: row?.mapping ? parseMapping(row.mapping) : DEFAULT_MAPPING,
    mappingCheck: row?.mappingCheck ?? null,
    rowFilter: row?.rowFilter ? readStoredRowFilter(row.rowFilter) : EMPTY_ROW_FILTER,
    writesEnabled: row?.writesEnabled ?? false,
    schedule: row?.schedule ? parseSchedule(row.schedule) : DEFAULT_SCHEDULE,
    zernioProfileId: row?.zernioProfileId ?? null,
  };
}

async function upsertSettings(values: Partial<typeof socialSettings.$inferInsert>) {
  await db.insert(socialSettings).values({ organizationId: currentOrganizationId(), ...values, updatedAt: new Date() })
    .onConflictDoUpdate({ target: socialSettings.organizationId, set: { ...values, updatedAt: new Date() } });
}

/**
 * Validates `mapping` against the live table and stores the result. Writes
 * to Baserow are enabled only when this finds every review field writable.
 */
export async function validateAndStoreMapping(mapping: FieldMapping, tableId: number, client: SocialBaserow): Promise<MappingCheck> {
  let check: MappingCheck;
  try {
    const fields = await client.fields(tableId);
    const dispatchFields = mapping.dispatchTable ? await client.fields(mapping.dispatchTable.tableId).catch(() => undefined) : undefined;
    check = validateMapping(mapping, fields, dispatchFields);
  } catch (error) {
    check = { ok: false, writable: false, problems: [{ field: String(tableId), role: "Table", problem: error instanceof BaserowError ? error.message : "Could not read the table." }], warnings: [] };
  }
  await upsertSettings({ baserowTableId: tableId, mapping, mappingCheck: { ...check, checkedAt: new Date().toISOString() }, writesEnabled: check.writable });
  return check;
}

export async function saveTableAndMapping(input: { tableId?: unknown; mapping?: unknown }, fetchImpl?: FetchLike, actor?: string): Promise<MappingCheck> {
  const tableId = Number(input.tableId);
  if (!Number.isInteger(tableId) || tableId <= 0) throw new SocialSettingsError("Choose a table.");
  const mapping = input.mapping === undefined ? (await loadSocialSettings()).mapping : parseMappingInput(input.mapping);
  const client = await baserowClient(fetchImpl);
  if (!client) throw new SocialSettingsError("Save the Baserow connection first.", 409);
  const tables = await client.tables().catch(() => []);
  if (!tables.some((table) => table.id === tableId)) throw new SocialSettingsError("The Baserow token cannot read that table.");
  if (mapping.dispatchTable && !tables.some((table) => table.id === mapping.dispatchTable!.tableId)) throw new SocialSettingsError("The Baserow token cannot read the dispatch table.");
  if (actor) await upsertSettings({ updatedBy: actor });
  // A filter names the old table's fields: a different table starts from every row.
  const previous = await loadSocialSettings();
  if (previous.tableId !== null && previous.tableId !== tableId) await upsertSettings({ rowFilter: null });
  return validateAndStoreMapping(mapping, tableId, client);
}

function parseMappingInput(value: unknown): FieldMapping {
  const mapping = parseMapping(value);
  if (mapping === DEFAULT_MAPPING && value !== DEFAULT_MAPPING) throw new SocialSettingsError("The field mapping is incomplete.");
  const names = JSON.stringify(mapping);
  if (names.length > 20_000) throw new SocialSettingsError("The field mapping is too large.");
  return mapping;
}

/* -------------------------------------------------------------- row filter */

export type RowPreview = { count: number; shown: { recordId: number; title: string }[]; limit: number | null };

function parseFilterOrThrow(input: unknown): RowFilter {
  try {
    return parseRowFilterInput(input);
  } catch (error) {
    throw new SocialSettingsError(error instanceof RowFilterError ? error.message : "The row filter is not valid.");
  }
}

async function filterContext(input: unknown, fetchImpl?: FetchLike) {
  const filter = parseFilterOrThrow(input);
  const client = await baserowClient(fetchImpl);
  if (!client) throw new SocialSettingsError("Save the Baserow connection first.", 409);
  const settings = await loadSocialSettings();
  if (!settings.tableId) throw new SocialSettingsError("Choose the content table first.", 409);
  const fields = await client.fields(settings.tableId).catch((error) => {
    throw new SocialSettingsError(error instanceof BaserowError ? error.message : "Could not read the table's fields.", 502);
  });
  const unknown = unknownFilterFields(filter, fields.map((f) => f.name));
  if (unknown.length) throw new SocialSettingsError(`The content table has no field named ${unknown.map((n) => `"${n}"`).join(", ")}.`);
  return { filter, client, settings, tableId: settings.tableId };
}

/** Runs a filter against the live table without saving it: how many rows match, and the first few titles. Read-only. */
export async function previewRowFilter(input: unknown, fetchImpl?: FetchLike): Promise<RowPreview> {
  const { filter, client, settings, tableId } = await filterContext(input, fetchImpl);
  try {
    const page = await client.rows(tableId, 1, 10, filter);
    return {
      count: page.count,
      shown: page.results.slice(0, filter.limit ?? 10).map((row) => {
        const item = mapRow(row, settings.mapping);
        return { recordId: item.recordId, title: item.title };
      }),
      limit: filter.limit,
    };
  } catch (error) {
    throw new SocialSettingsError(error instanceof BaserowError ? `Baserow refused the filter: ${error.message}` : "Could not run the filter.", 400);
  }
}

/** Saves the filter after one successful run against the live table. */
export async function saveRowFilter(input: unknown, actor: string, fetchImpl?: FetchLike): Promise<RowPreview> {
  const preview = await previewRowFilter(input, fetchImpl);
  const filter = parseFilterOrThrow(input);
  const empty = !filter.conditions.length && !filter.limit;
  await upsertSettings({ rowFilter: empty ? null : filter, updatedBy: actor });
  return preview;
}

export async function saveSchedule(input: { timeZone?: unknown; slots?: unknown; autoPost?: unknown }, actor: string): Promise<ScheduleSettings> {
  const timeZone = String(input.timeZone ?? "");
  if (!validTimeZone(timeZone)) throw new SocialSettingsError("Choose a valid time zone.");
  if (!Array.isArray(input.slots)) throw new SocialSettingsError("Add at least one posting slot.");
  const raw = input.slots.map(String);
  const slots = normalizeSlots(raw);
  if (slots.length !== new Set(raw.map((slot) => slot.trim())).size) throw new SocialSettingsError("Slots are 24-hour times like 09:30, each listed once.");
  if (!slots.length || slots.length > 24) throw new SocialSettingsError("Use between 1 and 24 daily slots.");
  const schedule: ScheduleSettings = { timeZone, slots, autoPost: input.autoPost === true };
  await upsertSettings({ schedule, updatedBy: actor });
  return schedule;
}

export async function saveZernioProfile(profileId: string) {
  await upsertSettings({ zernioProfileId: profileId });
}

/** Organizations with social settings: the background jobs' work list. */
export async function socialOrganizationIds(): Promise<string[]> {
  const rows = await db.select({ organizationId: socialSettings.organizationId }).from(socialSettings);
  return rows.map((row) => row.organizationId);
}

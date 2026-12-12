import "server-only";

import { and, asc, desc, eq, inArray, isNull, like, ne, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { gridProviderCredentials, gridProviders } from "@/lib/grid/schema";
import { decryptIntegrationCredentials, encryptIntegrationCredentials } from "@/lib/integrations/credentials";
import { safeMessage } from "@/lib/social/redact";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { baserowClient, BaserowError, type BaserowAuth, type BaserowClient, type FetchLike } from "./client";
import {
  createConnectionInput,
  credentialHint,
  defaultQuotaGroup,
  healthAfter,
  LEGACY_PROVIDER_KEYS,
  MANAGED_IN,
  nativeProviderKey,
  parseAuth,
  quotaGroupInput,
  quotaGroupUpdateInput,
  updateConnectionInput,
  workspaceInput,
  type ConnectionStorage,
  type CredentialsInput,
  type ParsedAuth,
  type PublicConnection,
  type PublicCredentialVersion,
  type PublicQuotaGroup,
  type PublicWorkspace,
} from "./connections";
import { BASEROW_CLOUD_ORIGIN, ORIGIN_MESSAGES, parseBaserowOrigin } from "./origin";
import {
  baserowConnections,
  baserowCredentialVersions,
  baserowQuotaGroups,
  baserowFields,
  baserowReconcileCursors,
  baserowRowMap,
  baserowSyncConflicts,
  baserowSyncOutbox,
  baserowTables,
  baserowWorkspaces,
  type BaserowConnectionRow,
  type BaserowCredentialSource,
  type BaserowWorkspacePurpose,
} from "./schema";

/**
 * The organization's Baserow connections (Phase 1, docs/baserow-cloud/plan.md
 * §3.1). Many per organization, one default, each in a quota group, each
 * workspace purpose assignable to one of them. One client (client.ts) for all.
 *
 * Credentials stay where every integration's do: a grid_providers row (by
 * per-organization key) with the secret encrypted in
 * grid_provider_credentials. Three storages:
 *  - native: created here, key `baserow-conn-<id>`;
 *  - social: Social Media's `social-baserow` row, still edited in Social
 *    settings (and rotatable here, written in Social's own format);
 *  - imported_leads: the Imported Leads `v2-provider-baserow` row (token only).
 * The two older rows are registered lazily (`ensureBaserowConnections`) the
 * first time anything here runs for an organization, and re-read each time,
 * so a save in the older pages shows up here as a new credential version.
 *
 * Every mutation takes a per-organization advisory lock, so concurrent
 * requests cannot leave two defaults (the partial unique index is the
 * last line of defence). HTTP calls to Baserow never run inside a
 * transaction.
 */

export class BaserowConnectionError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "BaserowConnectionError";
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Actor = string | null;
type Options = { fetch?: FetchLike };

const LEGACY: { storage: Exclude<ConnectionStorage, "native">; key: string; name: string; purpose: "social" | "general" }[] = [
  { storage: "social", key: LEGACY_PROVIDER_KEYS.social, name: "Social Media", purpose: "social" },
  { storage: "imported_leads", key: LEGACY_PROVIDER_KEYS.imported_leads, name: "Imported Leads CRM", purpose: "general" },
];

async function lockOrganization(tx: Tx) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`baserow-connections:${currentOrganizationId()}`}, 0))`);
}

function originOrThrow(value: string): { origin: string; deployment: "cloud" | "self_hosted" } {
  const result = parseBaserowOrigin(value);
  if (!result.ok) throw new BaserowConnectionError(ORIGIN_MESSAGES[result.reason]);
  return result;
}

function authOrThrow(input: CredentialsInput): ParsedAuth {
  const auth = parseAuth(input);
  if ("error" in auth) throw new BaserowConnectionError(auth.error);
  return auth;
}

/* ----------------------------------------------------------- stored credentials */

type StoredProvider = { config: Record<string, unknown>; encrypted: string | null; credentialUpdatedAt: Date | null };

async function providerRows(tx: Tx | typeof db, keys: string[]) {
  return tx.select({
    key: gridProviders.key, config: gridProviders.config,
    encrypted: gridProviderCredentials.encryptedPayload, credentialUpdatedAt: gridProviderCredentials.updatedAt,
  }).from(gridProviders)
    .leftJoin(gridProviderCredentials, eq(gridProviderCredentials.providerId, gridProviders.id))
    .where(and(inOrg(gridProviders), keys.length ? inArray(gridProviders.key, keys) : sql`false`));
}

/** What a stored provider row says about origin and method, without decrypting. */
function describeStored(storage: ConnectionStorage, config: Record<string, unknown>) {
  const values = (config.values ?? {}) as Record<string, string>;
  const fallback = storage === "imported_leads" ? (process.env.BASEROW_LOCAL_ORIGIN ?? BASEROW_CLOUD_ORIGIN) : BASEROW_CLOUD_ORIGIN;
  const rawOrigin = values.origin || fallback;
  const parsed = parseBaserowOrigin(rawOrigin);
  const origin = parsed.ok ? parsed.origin : rawOrigin.replace(/\/+$/, "");
  const authMethod: "token" | "password" = storage !== "imported_leads" && values.authMethod === "password" ? "password" : "token";
  return {
    origin,
    originAllowed: parsed.ok,
    deployment: (origin === "https://api.baserow.io" ? "cloud" : "self_hosted") as "cloud" | "self_hosted",
    authMethod,
    accountEmail: authMethod === "password" ? values.email || null : null,
  };
}

function decryptAuth(storage: ConnectionStorage, config: Record<string, unknown>, encrypted: string): ParsedAuth | null {
  try {
    const secrets = decryptIntegrationCredentials(encrypted);
    if (storage === "imported_leads") return secrets.secret ? { kind: "token", token: secrets.secret } : null;
    const values = (config.values ?? {}) as Record<string, string>;
    if (values.authMethod === "password") {
      return secrets.email && secrets.password ? { kind: "password", email: secrets.email, password: secrets.password } : null;
    }
    return secrets.token ? { kind: "token", token: secrets.token } : null;
  } catch {
    return null;
  }
}

/** Writes credentials in the storage's own format, so the older pages keep reading them. Returns the credential timestamp. */
async function writeCredentials(tx: Tx, connection: { storage: ConnectionStorage; providerKey: string; name: string }, origin: string, auth: ParsedAuth): Promise<Date> {
  const organizationId = currentOrganizationId();
  const hint = credentialHint(auth);
  const authValues: Record<string, string> = auth.kind === "token" ? { origin, authMethod: "token" } : { origin, authMethod: "password", email: auth.email };
  const secrets: Record<string, string> = auth.kind === "token" ? { token: auth.token } : { email: auth.email, password: auth.password };
  let providerId: string;

  if (connection.storage === "native") {
    const config = { baserowConnection: true, values: authValues, hints: auth.kind === "token" ? { token: hint } : { password: hint } };
    const [row] = await tx.insert(gridProviders).values({ organizationId, key: connection.providerKey, name: `Baserow: ${connection.name}`, config, enabled: true })
      .onConflictDoUpdate({ target: [gridProviders.organizationId, gridProviders.key], set: { config, name: `Baserow: ${connection.name}`, enabled: true, updatedAt: new Date() } })
      .returning({ id: gridProviders.id });
    providerId = row.id;
  } else if (connection.storage === "social") {
    const patch = { values: authValues, hints: auth.kind === "token" ? { token: hint } : { password: hint }, check: null };
    const [row] = await tx.update(gridProviders)
      .set({ config: sql`${gridProviders.config} || ${JSON.stringify(patch)}::jsonb`, updatedAt: new Date() })
      .where(and(inOrg(gridProviders), eq(gridProviders.key, connection.providerKey))).returning({ id: gridProviders.id });
    if (!row) throw new BaserowConnectionError("Social Media's Baserow connection was removed. Connect it again in Social Media settings.", 409);
    providerId = row.id;
  } else {
    if (auth.kind !== "token") throw new BaserowConnectionError("The Imported Leads connection uses a database token. Choose Token.");
    const [current] = await tx.select({ config: gridProviders.config }).from(gridProviders)
      .where(and(inOrg(gridProviders), eq(gridProviders.key, connection.providerKey)));
    if (!current) throw new BaserowConnectionError("The Imported Leads Baserow connection was removed. Connect it again in its settings.", 409);
    const old = current.config as Record<string, unknown>;
    const oldValues = (old.values ?? {}) as Record<string, string>;
    // A table chosen on another instance means nothing on this one.
    const values = oldValues.origin && oldValues.origin.replace(/\/+$/, "") !== origin ? { ...oldValues, origin, databaseId: "", tableId: "" } : { ...oldValues, origin };
    const config = { ...old, values, revision: crypto.randomUUID(), check: null, lastSuccess: null };
    const [row] = await tx.update(gridProviders).set({ config, updatedAt: new Date() })
      .where(and(inOrg(gridProviders), eq(gridProviders.key, connection.providerKey))).returning({ id: gridProviders.id });
    providerId = row.id;
    secrets.secret = auth.token;
    delete secrets.token;
  }

  const encryptedPayload = encryptIntegrationCredentials(secrets);
  const now = new Date();
  const [credential] = await tx.insert(gridProviderCredentials).values({ providerId, encryptedPayload, updatedAt: now })
    .onConflictDoUpdate({ target: gridProviderCredentials.providerId, set: { encryptedPayload, updatedAt: now } })
    .returning({ updatedAt: gridProviderCredentials.updatedAt });
  return credential.updatedAt ?? now;
}

/* ------------------------------------------------------------- quota groups */

async function quotaGroupForOrigin(tx: Tx, origin: string): Promise<string> {
  const organizationId = currentOrganizationId();
  const [existing] = await tx.select({ id: baserowQuotaGroups.id }).from(baserowQuotaGroups)
    .where(and(inOrg(baserowQuotaGroups), eq(baserowQuotaGroups.origin, origin))).orderBy(asc(baserowQuotaGroups.createdAt)).limit(1);
  if (existing) return existing.id;
  const base = defaultQuotaGroup(origin);
  const taken = new Set((await tx.select({ name: baserowQuotaGroups.name }).from(baserowQuotaGroups).where(inOrg(baserowQuotaGroups))).map((r) => r.name.toLowerCase()));
  let name = base.name;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base.name} (${n})`;
  const [created] = await tx.insert(baserowQuotaGroups).values({ organizationId, name, origin, scope: base.scope }).returning({ id: baserowQuotaGroups.id });
  return created.id;
}

async function quotaGroupOrThrow(tx: Tx | typeof db, id: string, origin: string): Promise<string> {
  const [group] = await tx.select({ id: baserowQuotaGroups.id, origin: baserowQuotaGroups.origin }).from(baserowQuotaGroups)
    .where(and(inOrg(baserowQuotaGroups), eq(baserowQuotaGroups.id, id)));
  if (!group) throw new BaserowConnectionError("That quota group does not exist.", 404);
  if (group.origin !== origin) throw new BaserowConnectionError("A quota group holds connections to one Baserow instance; this connection uses another.");
  return group.id;
}

/* ---------------------------------------------------------------- versions */

async function addVersion(tx: Tx, connectionId: string, entry: {
  source: BaserowCredentialSource; authMethod: "token" | "password"; keyHint: string | null; origin: string; changedBy: Actor; credentialUpdatedAt: Date | null;
}) {
  const [last] = await tx.select({ version: baserowCredentialVersions.version }).from(baserowCredentialVersions)
    .where(and(inOrg(baserowCredentialVersions), eq(baserowCredentialVersions.connectionId, connectionId)))
    .orderBy(desc(baserowCredentialVersions.version)).limit(1);
  const now = new Date();
  // The previous credential stops being the live one.
  await tx.update(baserowCredentialVersions).set({ revokedAt: now })
    .where(and(inOrg(baserowCredentialVersions), eq(baserowCredentialVersions.connectionId, connectionId), isNull(baserowCredentialVersions.revokedAt)));
  await tx.insert(baserowCredentialVersions).values({
    organizationId: currentOrganizationId(), connectionId, version: (last?.version ?? 0) + 1, ...entry,
    revokedAt: entry.source === "revoked" ? now : null,
  });
}

/* ----------------------------------------------- registering the older rows */

/**
 * Registers `social-baserow` and `v2-provider-baserow` as connections, and
 * keeps every connection in step with its stored credentials: a save in the
 * older pages becomes a new credential version; a removed row marks the
 * connection disconnected (and no longer default); a re-added row reattaches.
 * Idempotent. Decrypts only to compute a masked hint.
 */
export async function ensureBaserowConnections(): Promise<void> {
  await db.transaction(async (tx) => {
    await lockOrganization(tx);
    const organizationId = currentOrganizationId();
    const connections = await tx.select().from(baserowConnections).where(inOrg(baserowConnections));
    const providers = await tx.select({
      key: gridProviders.key, config: gridProviders.config,
      encrypted: gridProviderCredentials.encryptedPayload, credentialUpdatedAt: gridProviderCredentials.updatedAt,
    }).from(gridProviders)
      .leftJoin(gridProviderCredentials, eq(gridProviderCredentials.providerId, gridProviders.id))
      .where(and(inOrg(gridProviders), or(inArray(gridProviders.key, LEGACY.map((l) => l.key)), like(gridProviders.key, "baserow-conn-%"))));
    const byKey = new Map(providers.map((p) => [p.key, p as StoredProvider & { key: string }]));
    const hasDefault = connections.some((c) => c.isDefault);

    for (const legacy of LEGACY) {
      const stored = byKey.get(legacy.key);
      if (!stored?.encrypted || connections.some((c) => c.providerKey === legacy.key)) continue;
      const described = describeStored(legacy.storage, stored.config);
      const quotaGroupId = await quotaGroupForOrigin(tx, described.origin);
      const takenNames = new Set(connections.filter((c) => !c.disconnectedAt).map((c) => c.name.toLowerCase()));
      let name = legacy.name;
      for (let n = 2; takenNames.has(name.toLowerCase()); n++) name = `${legacy.name} (${n})`;
      const [created] = await tx.insert(baserowConnections).values({
        organizationId, providerKey: legacy.key, storage: legacy.storage, name, purpose: legacy.purpose,
        origin: described.origin, deployment: described.deployment, authMethod: described.authMethod, accountEmail: described.accountEmail,
        isDefault: legacy.storage === "imported_leads" && !hasDefault, quotaGroupId,
        status: described.originAllowed ? "unchecked" : "failing",
        lastError: described.originAllowed ? null : "This Baserow URL is no longer allowed by the server.",
        createdBy: "Registered from existing settings",
      }).returning();
      connections.push(created);
      const auth = decryptAuth(legacy.storage, stored.config, stored.encrypted);
      await addVersion(tx, created.id, {
        source: "backfill", authMethod: described.authMethod, keyHint: auth ? credentialHint(auth) : null,
        origin: described.origin, changedBy: "Registered from existing settings", credentialUpdatedAt: stored.credentialUpdatedAt,
      });
    }

    for (const connection of connections) {
      const stored = byKey.get(connection.providerKey);
      if (!stored?.encrypted) {
        if (!connection.disconnectedAt) {
          await tx.update(baserowConnections).set({ disconnectedAt: new Date(), isDefault: false, status: "disconnected", updatedAt: new Date() })
            .where(and(inOrg(baserowConnections), eq(baserowConnections.id, connection.id)));
          await tx.update(baserowCredentialVersions).set({ revokedAt: new Date() })
            .where(and(inOrg(baserowCredentialVersions), eq(baserowCredentialVersions.connectionId, connection.id), isNull(baserowCredentialVersions.revokedAt)));
        }
        continue;
      }
      const described = describeStored(connection.storage, stored.config);
      const patch: Partial<BaserowConnectionRow> = {};
      if (connection.disconnectedAt) Object.assign(patch, { disconnectedAt: null, status: "unchecked" });
      if (described.origin !== connection.origin) {
        Object.assign(patch, { origin: described.origin, deployment: described.deployment, quotaGroupId: await quotaGroupForOrigin(tx, described.origin), status: "unchecked" });
      }
      if (described.authMethod !== connection.authMethod || described.accountEmail !== connection.accountEmail) {
        Object.assign(patch, { authMethod: described.authMethod, accountEmail: described.accountEmail });
      }
      if (Object.keys(patch).length) {
        await tx.update(baserowConnections).set({ ...patch, updatedAt: new Date() })
          .where(and(inOrg(baserowConnections), eq(baserowConnections.id, connection.id)));
      }
      const [latest] = await tx.select({ credentialUpdatedAt: baserowCredentialVersions.credentialUpdatedAt }).from(baserowCredentialVersions)
        .where(and(inOrg(baserowCredentialVersions), eq(baserowCredentialVersions.connectionId, connection.id)))
        .orderBy(desc(baserowCredentialVersions.version)).limit(1);
      const changed = stored.credentialUpdatedAt && (!latest?.credentialUpdatedAt || stored.credentialUpdatedAt.getTime() > latest.credentialUpdatedAt.getTime());
      if (changed) {
        const auth = decryptAuth(connection.storage, stored.config, stored.encrypted);
        await addVersion(tx, connection.id, {
          source: "legacy_settings", authMethod: described.authMethod, keyHint: auth ? credentialHint(auth) : null,
          origin: described.origin, changedBy: `Saved in ${MANAGED_IN[connection.storage]}`, credentialUpdatedAt: stored.credentialUpdatedAt,
        });
      }
    }
  });
}

/* ------------------------------------------------------------------ reading */

async function connectionRow(id: string): Promise<BaserowConnectionRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new BaserowConnectionError("Connection not found.", 404);
  const [row] = await db.select().from(baserowConnections).where(and(inOrg(baserowConnections), eq(baserowConnections.id, id)));
  if (!row) throw new BaserowConnectionError("Connection not found.", 404);
  return row;
}

async function toPublic(rows: BaserowConnectionRow[]): Promise<PublicConnection[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const versions = await db.select().from(baserowCredentialVersions)
    .where(and(inOrg(baserowCredentialVersions), inArray(baserowCredentialVersions.connectionId, ids)))
    .orderBy(desc(baserowCredentialVersions.version));
  const groups = await db.select().from(baserowQuotaGroups).where(inOrg(baserowQuotaGroups));
  const groupById = new Map(groups.map((g) => [g.id, g]));
  return rows.map((row) => {
    const latest = versions.find((v) => v.connectionId === row.id);
    const group = groupById.get(row.quotaGroupId);
    return {
      id: row.id, name: row.name, provider: "Baserow", purpose: row.purpose, storage: row.storage, managedIn: MANAGED_IN[row.storage],
      origin: row.origin, deployment: row.deployment, authMethod: row.authMethod, keyType: row.authMethod === "token" ? "Token" : "Login",
      accountEmail: row.accountEmail, keyHint: latest?.keyHint ?? null, keyVersion: latest?.version ?? null,
      lastRotatedAt: latest?.createdAt.toISOString() ?? null, isDefault: row.isDefault, status: row.status,
      lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null, lastSuccessAt: row.lastSuccessAt?.toISOString() ?? null,
      lastCheckResult: row.lastError, consecutiveFailures: row.consecutiveFailures,
      quotaGroup: { id: row.quotaGroupId, name: group?.name ?? "", maxConcurrency: group?.maxConcurrency ?? 0 },
      connectedBy: row.createdBy, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    };
  });
}

export async function getBaserowConnection(id: string): Promise<PublicConnection> {
  await ensureBaserowConnections();
  const [connection] = await toPublic([await connectionRow(id)]);
  return connection;
}

export async function listBaserowConnections(): Promise<{ connections: PublicConnection[]; quotaGroups: PublicQuotaGroup[]; workspaces: PublicWorkspace[] }> {
  await ensureBaserowConnections();
  const rows = await db.select().from(baserowConnections).where(inOrg(baserowConnections))
    .orderBy(desc(baserowConnections.isDefault), asc(baserowConnections.createdAt));
  const groups = await db.select().from(baserowQuotaGroups).where(inOrg(baserowQuotaGroups)).orderBy(asc(baserowQuotaGroups.createdAt));
  const workspaces = await db.select().from(baserowWorkspaces).where(inOrg(baserowWorkspaces)).orderBy(asc(baserowWorkspaces.createdAt));
  return {
    connections: await toPublic(rows),
    quotaGroups: groups.map((g) => ({
      id: g.id, name: g.name, origin: g.origin, scope: g.scope, maxConcurrency: g.maxConcurrency,
      connections: rows.filter((r) => r.quotaGroupId === g.id && !r.disconnectedAt).length,
    })),
    workspaces: workspaces.map(toPublicWorkspace),
  };
}

export function toPublicWorkspace(w: typeof baserowWorkspaces.$inferSelect): PublicWorkspace {
  return {
    id: w.id, purpose: w.purpose, name: w.name, connectionId: w.connectionId, baserowWorkspaceId: w.baserowWorkspaceId,
    databaseId: w.databaseId, rowsUsed: w.rowsUsed, rowLimit: w.rowLimit,
    status: w.status, checkedAt: w.checkedAt?.toISOString() ?? null, blueprintVersion: w.blueprintVersion,
  };
}

export async function credentialHistory(id: string): Promise<PublicCredentialVersion[]> {
  await ensureBaserowConnections();
  await connectionRow(id);
  const rows = await db.select().from(baserowCredentialVersions)
    .where(and(inOrg(baserowCredentialVersions), eq(baserowCredentialVersions.connectionId, id)))
    .orderBy(desc(baserowCredentialVersions.version));
  return rows.map((v) => ({
    version: v.version, source: v.source, authMethod: v.authMethod, keyHint: v.keyHint, origin: v.origin,
    changedBy: v.changedBy, createdAt: v.createdAt.toISOString(), revokedAt: v.revokedAt?.toISOString() ?? null,
  }));
}

/* --------------------------------------------------------------- live check */

type LiveCheck = { ok: boolean; message: string; httpStatus: number | null };

async function liveCheck(origin: string, auth: BaserowAuth, options: Options): Promise<LiveCheck> {
  const secrets = auth.kind === "token" ? [auth.token] : [auth.password];
  try {
    const client = baserowClient(origin, auth, { fetch: options.fetch, timeoutMs: 12_000 });
    await client.checkToken();
    const tables = await client.tables();
    const who = auth.kind === "token" ? "The token" : "The account";
    return { ok: true, message: `Connected. ${who} can read ${tables.length} table${tables.length === 1 ? "" : "s"}.`, httpStatus: null };
  } catch (error) {
    const status = error instanceof BaserowError ? error.status : null;
    const message = error instanceof BaserowError ? safeMessage(error.message, secrets) : "Could not reach Baserow.";
    return { ok: false, message, httpStatus: status };
  }
}

/* ---------------------------------------------------------------- creating */

export async function createBaserowConnection(body: unknown, actor: Actor, options: Options = {}): Promise<PublicConnection> {
  const parsed = createConnectionInput.safeParse(body);
  if (!parsed.success) throw new BaserowConnectionError(parsed.error.issues[0]?.message ?? "Check the connection fields.");
  const input = parsed.data;
  const { origin, deployment } = originOrThrow(input.origin);
  const auth = authOrThrow(input);
  if (input.makeDefault && input.purpose !== "general") throw new BaserowConnectionError("Only a general connection can be the default.");
  await ensureBaserowConnections();
  // Another organization's (or a missing) quota group is refused before any credential leaves for Baserow.
  if (input.quotaGroupId) await quotaGroupOrThrow(db, input.quotaGroupId, origin);

  const check = await liveCheck(origin, auth, options);
  if (!check.ok) throw new BaserowConnectionError(check.message, check.httpStatus === null ? 502 : 400);

  const id = crypto.randomUUID();
  await db.transaction(async (tx) => {
    await lockOrganization(tx);
    const [clash] = await tx.select({ id: baserowConnections.id }).from(baserowConnections)
      .where(and(inOrg(baserowConnections), isNull(baserowConnections.disconnectedAt), sql`lower(${baserowConnections.name}) = lower(${input.name})`));
    if (clash) throw new BaserowConnectionError("A connection with that name already exists.", 409);
    const quotaGroupId = input.quotaGroupId ? await quotaGroupOrThrow(tx, input.quotaGroupId, origin) : await quotaGroupForOrigin(tx, origin);
    const [current] = await tx.select({ id: baserowConnections.id }).from(baserowConnections)
      .where(and(inOrg(baserowConnections), eq(baserowConnections.isDefault, true)));
    const makeDefault = input.purpose === "general" && (input.makeDefault === true || !current);
    if (makeDefault && current) {
      await tx.update(baserowConnections).set({ isDefault: false, updatedAt: new Date() }).where(and(inOrg(baserowConnections), eq(baserowConnections.id, current.id)));
    }
    const providerKey = nativeProviderKey(id);
    const credentialUpdatedAt = await writeCredentials(tx, { storage: "native", providerKey, name: input.name }, origin, auth);
    const now = new Date();
    await tx.insert(baserowConnections).values({
      organizationId: currentOrganizationId(), id, providerKey, storage: "native", name: input.name, purpose: input.purpose,
      origin, deployment, authMethod: auth.kind, accountEmail: auth.kind === "password" ? auth.email : null,
      isDefault: makeDefault, quotaGroupId, status: "healthy", lastCheckedAt: now, lastSuccessAt: now, createdBy: actor,
    });
    await addVersion(tx, id, { source: "created", authMethod: auth.kind, keyHint: credentialHint(auth), origin, changedBy: actor, credentialUpdatedAt });
  });
  return getBaserowConnection(id);
}

export const SOCIAL_COPY_NAME = "Baserow Cloud";

/**
 * Reuses Social Media's Baserow sign-in for the AgentSDR workspaces. Its
 * stored credentials are decrypted and re-encrypted server-side into a new
 * native general connection (made the default); nothing reaches the browser.
 * Social's own connection stays separate, as Phase 1 requires: a later
 * password change in Social Media settings does not reach this copy (rotate
 * it here). Idempotent: an existing connected copy for the same account and
 * origin is returned instead.
 */
export async function connectionFromSocialSignIn(actor: Actor, options: Options = {}): Promise<PublicConnection> {
  await ensureBaserowConnections();
  const rows = await db.select().from(baserowConnections).where(and(inOrg(baserowConnections), isNull(baserowConnections.disconnectedAt)));
  const social = rows.find((r) => r.storage === "social");
  if (!social) throw new BaserowConnectionError("Connect Baserow in Settings → Social Media first.", 409);
  const resolved = await resolveCredentials(social);
  if (!resolved) throw new BaserowConnectionError("Social Media's stored Baserow sign-in could not be read. Save it again in Settings → Social Media.", 409);
  const existing = rows.find((r) => r.storage === "native" && r.purpose === "general" && r.origin === resolved.origin
    && r.authMethod === resolved.auth.kind && r.accountEmail === (resolved.auth.kind === "password" ? resolved.auth.email : null));
  if (existing) return existing.isDefault ? getBaserowConnection(existing.id) : setDefaultBaserowConnection(existing.id);
  let name = SOCIAL_COPY_NAME;
  const taken = new Set(rows.map((r) => r.name.toLowerCase()));
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${SOCIAL_COPY_NAME} (${n})`;
  const body = resolved.auth.kind === "token"
    ? { origin: resolved.origin, authMethod: "token" as const, token: resolved.auth.token }
    : { origin: resolved.origin, authMethod: "password" as const, email: resolved.auth.email, password: resolved.auth.password };
  return createBaserowConnection({ ...body, name, purpose: "general", makeDefault: true }, actor ? `${actor} (Social Media's sign-in)` : "Social Media's sign-in", options);
}

/* ---------------------------------------------------------------- updating */

export async function setDefaultBaserowConnection(id: string): Promise<PublicConnection> {
  await db.transaction(async (tx) => {
    await lockOrganization(tx);
    const [row] = await tx.select().from(baserowConnections).where(and(inOrg(baserowConnections), eq(baserowConnections.id, id)));
    if (!row) throw new BaserowConnectionError("Connection not found.", 404);
    if (row.disconnectedAt) throw new BaserowConnectionError("A disconnected connection cannot be the default.", 409);
    if (row.purpose !== "general") throw new BaserowConnectionError("Only a general connection can be the default.");
    await tx.update(baserowConnections).set({ isDefault: false, updatedAt: new Date() })
      .where(and(inOrg(baserowConnections), eq(baserowConnections.isDefault, true), sql`${baserowConnections.id} <> ${id}`));
    await tx.update(baserowConnections).set({ isDefault: true, updatedAt: new Date() })
      .where(and(inOrg(baserowConnections), eq(baserowConnections.id, id)));
  });
  return getBaserowConnection(id);
}

/**
 * Renames, re-purposes, moves to another quota group, makes default, or
 * rotates credentials. New credentials (and any origin change, which only
 * comes with them) are checked live before anything is saved.
 */
export async function updateBaserowConnection(id: string, body: unknown, actor: Actor, options: Options = {}): Promise<PublicConnection> {
  const parsed = updateConnectionInput.safeParse(body);
  if (!parsed.success) throw new BaserowConnectionError(parsed.error.issues[0]?.message ?? "Check the connection fields.");
  const input = parsed.data;
  await ensureBaserowConnections();
  const existing = await connectionRow(id);
  if (existing.disconnectedAt) throw new BaserowConnectionError("This connection is disconnected.", 409);
  if (input.purpose && input.purpose !== existing.purpose && existing.storage !== "native") {
    throw new BaserowConnectionError(`This connection's purpose is fixed; it belongs to ${MANAGED_IN[existing.storage]}.`);
  }

  let rotation: { origin: string; deployment: "cloud" | "self_hosted"; auth: ParsedAuth; check: LiveCheck } | null = null;
  if (input.credentials) {
    const { origin, deployment } = originOrThrow(input.credentials.origin);
    const auth = authOrThrow(input.credentials);
    if (input.quotaGroupId) await quotaGroupOrThrow(db, input.quotaGroupId, origin);
    if (existing.storage === "imported_leads" && auth.kind !== "token") throw new BaserowConnectionError("The Imported Leads connection uses a database token. Choose Token.");
    const check = await liveCheck(origin, auth, options);
    if (!check.ok) throw new BaserowConnectionError(check.message, check.httpStatus === null ? 502 : 400);
    rotation = { origin, deployment, auth, check };
  }

  await db.transaction(async (tx) => {
    await lockOrganization(tx);
    const [row] = await tx.select().from(baserowConnections).where(and(inOrg(baserowConnections), eq(baserowConnections.id, id)));
    if (!row || row.disconnectedAt) throw new BaserowConnectionError("Connection not found.", 404);
    const patch: Partial<BaserowConnectionRow> = { updatedAt: new Date() };
    if (input.name && input.name !== row.name) {
      const [clash] = await tx.select({ id: baserowConnections.id }).from(baserowConnections)
        .where(and(inOrg(baserowConnections), isNull(baserowConnections.disconnectedAt), sql`lower(${baserowConnections.name}) = lower(${input.name})`, sql`${baserowConnections.id} <> ${id}`));
      if (clash) throw new BaserowConnectionError("A connection with that name already exists.", 409);
      patch.name = input.name;
    }
    const purpose = input.purpose ?? row.purpose;
    if (purpose !== row.purpose) {
      patch.purpose = purpose;
      if (row.isDefault && purpose !== "general") patch.isDefault = false;
    }
    const origin = rotation?.origin ?? row.origin;
    if (rotation) {
      const credentialUpdatedAt = await writeCredentials(tx, { storage: row.storage, providerKey: row.providerKey, name: patch.name ?? row.name }, rotation.origin, rotation.auth);
      const now = new Date();
      Object.assign(patch, {
        origin, deployment: rotation.deployment, authMethod: rotation.auth.kind, accountEmail: rotation.auth.kind === "password" ? rotation.auth.email : null,
        status: "healthy", lastCheckedAt: now, lastSuccessAt: now, consecutiveFailures: 0, lastError: null, lastHttpStatus: null,
      });
      if (origin !== row.origin && !input.quotaGroupId) patch.quotaGroupId = await quotaGroupForOrigin(tx, origin);
      await addVersion(tx, id, { source: "rotated", authMethod: rotation.auth.kind, keyHint: credentialHint(rotation.auth), origin, changedBy: actor, credentialUpdatedAt });
      await releaseCredentialBlocks(tx, id);
    } else if (row.storage === "native" && patch.name) {
      await tx.update(gridProviders).set({ name: `Baserow: ${patch.name}`, updatedAt: new Date() })
        .where(and(inOrg(gridProviders), eq(gridProviders.key, row.providerKey)));
    }
    if (input.quotaGroupId) patch.quotaGroupId = await quotaGroupOrThrow(tx, input.quotaGroupId, origin);
    await tx.update(baserowConnections).set(patch).where(and(inOrg(baserowConnections), eq(baserowConnections.id, id)));
  });

  if (input.makeDefault) return setDefaultBaserowConnection(id);
  return getBaserowConnection(id);
}

/** Native connections only: removes the stored credentials and keeps the row (and its history) as disconnected. */
/**
 * Disconnect (plan §12 #30): workspaces on this connection stop syncing first
 * (their webhooks removed while the credentials still work, best effort), then
 * their queued pushes are cancelled — a worker holding one finds its row gone
 * and writes nothing — and the credentials are revoked. `cancelledSync` is how
 * many pushes were dropped; switching sync on again re-queues every record.
 */
export async function disconnectBaserowConnection(id: string, actor: Actor, options: Options = {}): Promise<PublicConnection & { cancelledSync: number }> {
  await ensureBaserowConnections();
  const existing = await connectionRow(id);
  if (existing.storage !== "native") {
    throw new BaserowConnectionError(`Disconnect this connection in ${MANAGED_IN[existing.storage]}.`, 409);
  }
  let cancelledSync = 0;
  if (!existing.disconnectedAt) {
    const using = await db.select().from(baserowWorkspaces).where(and(inOrg(baserowWorkspaces), eq(baserowWorkspaces.connectionId, id)));
    const { setBaserowSync } = await import("./sync/admin.server");
    for (const workspace of using.filter((w) => w.syncEnabled)) {
      try {
        await setBaserowSync(workspace.purpose, false, actor, options);
      } catch (error) {
        console.warn(`[baserow] switching sync off for ${workspace.purpose} before disconnecting: ${safeMessage(error)}`);
        await db.update(baserowWorkspaces).set({ syncEnabled: false, updatedAt: new Date() }).where(and(inOrg(baserowWorkspaces), eq(baserowWorkspaces.id, workspace.id)));
      }
    }
    await db.transaction(async (tx) => {
      await lockOrganization(tx);
      if (using.length) {
        const dropped = await tx.delete(baserowSyncOutbox).where(and(inOrg(baserowSyncOutbox), ne(baserowSyncOutbox.status, "synced"),
          inArray(baserowSyncOutbox.tableId, tx.select({ id: baserowTables.id }).from(baserowTables)
            .where(and(inOrg(baserowTables), inArray(baserowTables.workspaceId, using.map((w) => w.id))))))).returning({ id: baserowSyncOutbox.id });
        cancelledSync = dropped.length;
      }
      await tx.delete(gridProviders).where(and(inOrg(gridProviders), eq(gridProviders.key, existing.providerKey)));
      await tx.update(baserowConnections).set({ disconnectedAt: new Date(), isDefault: false, status: "disconnected", updatedAt: new Date() })
        .where(and(inOrg(baserowConnections), eq(baserowConnections.id, id)));
      await addVersion(tx, id, { source: "revoked", authMethod: existing.authMethod, keyHint: null, origin: existing.origin, changedBy: actor, credentialUpdatedAt: null });
    });
  }
  return { ...(await getBaserowConnection(id)), cancelledSync };
}

/* ------------------------------------------------------------------ health */

/** Read-only check (token check or sign-in, then the table list). Records health; never throws for a Baserow failure. */
/**
 * Rows the sync parked because this connection could not sign in (plan §12
 * #8 password changed, #24 credentials unreadable) wait for a person, not a
 * retry budget. New credentials or a check that works release them; a
 * `permission`, `not_found` or row-limit block stays for the person to fix.
 */
async function releaseCredentialBlocks(executor: Pick<typeof db, "update" | "select">, connectionId: string): Promise<number> {
  const released = await executor.update(baserowSyncOutbox).set({ status: "pending", nextAttemptAt: new Date(), errorCode: null, error: null, updatedAt: new Date() })
    .where(and(inOrg(baserowSyncOutbox), eq(baserowSyncOutbox.status, "blocked"), inArray(baserowSyncOutbox.errorCode, ["auth_failed", "connection"]),
      inArray(baserowSyncOutbox.tableId, executor.select({ id: baserowTables.id }).from(baserowTables).innerJoin(baserowWorkspaces, eq(baserowWorkspaces.id, baserowTables.workspaceId))
        .where(and(inOrg(baserowTables), eq(baserowWorkspaces.connectionId, connectionId))))))
    .returning({ id: baserowSyncOutbox.id });
  return released.length;
}

export async function checkBaserowConnection(id: string, options: Options = {}): Promise<{ connection: PublicConnection; ok: boolean; message: string }> {
  await ensureBaserowConnections();
  const row = await connectionRow(id);
  if (row.disconnectedAt) throw new BaserowConnectionError("This connection is disconnected.", 409);
  const resolved = await resolveCredentials(row);
  const check: LiveCheck = resolved ? await liveCheck(resolved.origin, resolved.auth, options) : { ok: false, message: "The stored credentials could not be read. Enter them again.", httpStatus: null };
  const now = new Date();
  const status = resolved ? healthAfter(check.ok, check.httpStatus) : "auth_failed";
  await db.update(baserowConnections).set({
    status, lastCheckedAt: now, updatedAt: now, lastHttpStatus: check.httpStatus,
    ...(check.ok
      ? { lastSuccessAt: now, consecutiveFailures: 0, lastError: null }
      : { consecutiveFailures: sql`${baserowConnections.consecutiveFailures} + 1`, lastError: check.message }),
  }).where(and(inOrg(baserowConnections), eq(baserowConnections.id, id), isNull(baserowConnections.disconnectedAt)));
  if (check.ok) await releaseCredentialBlocks(db, id);
  return { connection: await getBaserowConnection(id), ok: check.ok, message: check.message };
}

/* -------------------------------------------------------------- quota groups */

export async function createQuotaGroup(body: unknown): Promise<PublicQuotaGroup> {
  const parsed = quotaGroupInput.safeParse(body);
  if (!parsed.success) throw new BaserowConnectionError(parsed.error.issues[0]?.message ?? "Check the quota group fields.");
  const { origin } = originOrThrow(parsed.data.origin);
  const created = await db.transaction(async (tx) => {
    await lockOrganization(tx);
    const [clash] = await tx.select({ id: baserowQuotaGroups.id }).from(baserowQuotaGroups)
      .where(and(inOrg(baserowQuotaGroups), sql`lower(${baserowQuotaGroups.name}) = lower(${parsed.data.name})`));
    if (clash) throw new BaserowConnectionError("A quota group with that name already exists.", 409);
    const [row] = await tx.insert(baserowQuotaGroups).values({
      organizationId: currentOrganizationId(), name: parsed.data.name, origin, scope: parsed.data.scope, maxConcurrency: parsed.data.maxConcurrency,
    }).returning();
    return row;
  });
  return { id: created.id, name: created.name, origin: created.origin, scope: created.scope, maxConcurrency: created.maxConcurrency, connections: 0 };
}

export async function updateQuotaGroup(id: string, body: unknown): Promise<PublicQuotaGroup> {
  const parsed = quotaGroupUpdateInput.safeParse(body);
  if (!parsed.success) throw new BaserowConnectionError(parsed.error.issues[0]?.message ?? "Check the quota group fields.");
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new BaserowConnectionError("Quota group not found.", 404);
  const [row] = await db.update(baserowQuotaGroups).set({ ...parsed.data, updatedAt: new Date() })
    .where(and(inOrg(baserowQuotaGroups), eq(baserowQuotaGroups.id, id))).returning();
  if (!row) throw new BaserowConnectionError("Quota group not found.", 404);
  const members = await db.select({ id: baserowConnections.id }).from(baserowConnections)
    .where(and(inOrg(baserowConnections), eq(baserowConnections.quotaGroupId, id), isNull(baserowConnections.disconnectedAt)));
  return { id: row.id, name: row.name, origin: row.origin, scope: row.scope, maxConcurrency: row.maxConcurrency, connections: members.length };
}

/* ---------------------------------------------------------------- workspaces */

/** Assigns a connection to a workspace purpose (one row per purpose; `custom` may repeat). */
/**
 * A workspace pointed at another Baserow (plan §12 #16: a move to self-hosted,
 * another account or database) keeps its registry rows but nothing that named
 * the old instance: Baserow table and field ids, the webhook, the row map,
 * the reconcile cursors, queued pushes and open conflicts about old rows. The
 * next structure check finds the tables again by name, and switching sync on
 * fills the new workspace from PostgreSQL. AgentSDR's own data is untouched.
 */
async function forgetPreviousTarget(tx: Pick<typeof db, "select" | "update" | "delete">, workspaceId: string): Promise<void> {
  const tables = tx.select({ id: baserowTables.id }).from(baserowTables).where(and(inOrg(baserowTables), eq(baserowTables.workspaceId, workspaceId)));
  await tx.delete(baserowRowMap).where(and(inOrg(baserowRowMap), inArray(baserowRowMap.tableId, tables)));
  await tx.delete(baserowSyncOutbox).where(and(inOrg(baserowSyncOutbox), inArray(baserowSyncOutbox.tableId, tables)));
  await tx.delete(baserowReconcileCursors).where(and(inOrg(baserowReconcileCursors), inArray(baserowReconcileCursors.tableId, tables)));
  await tx.update(baserowSyncConflicts).set({ status: "resolved", resolution: "workspace_moved", resolvedBy: "system", resolvedAt: new Date() })
    .where(and(inOrg(baserowSyncConflicts), eq(baserowSyncConflicts.status, "open"), inArray(baserowSyncConflicts.tableId, tables)));
  await tx.update(baserowFields).set({ baserowFieldId: null, actualName: null, actualType: null, status: "unchecked", detail: null, updatedAt: new Date() })
    .where(and(inOrg(baserowFields), inArray(baserowFields.tableId, tables)));
  await tx.update(baserowTables).set({
    baserowTableId: null, status: "unchecked", rowCount: null, syncStatus: "not_started", lastCheckedAt: null, lastSyncedAt: null,
    lastReconciledAt: null, webhookId: null, webhookSecret: null, updatedAt: new Date(),
  }).where(and(inOrg(baserowTables), eq(baserowTables.workspaceId, workspaceId)));
  await tx.update(baserowWorkspaces).set({ status: "unchecked", rowsUsed: null, rowsCheckedAt: null, checkedAt: null })
    .where(and(inOrg(baserowWorkspaces), eq(baserowWorkspaces.id, workspaceId)));
}

export async function assignBaserowWorkspace(body: unknown): Promise<PublicWorkspace> {
  const parsed = workspaceInput.safeParse(body);
  if (!parsed.success) throw new BaserowConnectionError(parsed.error.issues[0]?.message ?? "Check the workspace fields.");
  const input = parsed.data;
  await ensureBaserowConnections();
  const connection = await connectionRow(input.connectionId);
  if (connection.disconnectedAt) throw new BaserowConnectionError("That connection is disconnected.", 409);
  if (input.purpose === "social" ? connection.purpose === "provisioning" : connection.purpose === "social") {
    throw new BaserowConnectionError(input.purpose === "social"
      ? "Choose a general or Social Media connection for the Social Media workspace."
      : "Social Media's connection serves the Social Media workspace only.");
  }
  const name = input.name ?? ({ access: "AgentSDR Access", leads_crm: "AgentSDR Leads & CRM", campaigns: "AgentSDR Campaigns & Analytics", social: "Social Media", custom: "Custom" } as const)[input.purpose];
  const values = {
    connectionId: connection.id, name, baserowWorkspaceId: input.baserowWorkspaceId ?? null, databaseId: input.databaseId ?? null, updatedAt: new Date(),
  };
  const row = await db.transaction(async (tx) => {
    await lockOrganization(tx);
    if (input.purpose !== "custom") {
      const [existing] = await tx.select().from(baserowWorkspaces)
        .where(and(inOrg(baserowWorkspaces), eq(baserowWorkspaces.purpose, input.purpose)));
      if (existing) {
        const moved = existing.connectionId !== values.connectionId || existing.baserowWorkspaceId !== values.baserowWorkspaceId || existing.databaseId !== values.databaseId;
        if (moved && existing.syncEnabled) {
          throw new BaserowConnectionError("Switch sync off for this workspace before pointing it at another Baserow workspace.", 409);
        }
        if (moved) await forgetPreviousTarget(tx, existing.id);
        const [updated] = await tx.update(baserowWorkspaces).set(values).where(and(inOrg(baserowWorkspaces), eq(baserowWorkspaces.id, existing.id))).returning();
        return updated;
      }
    }
    const [created] = await tx.insert(baserowWorkspaces).values({ organizationId: currentOrganizationId(), purpose: input.purpose, ...values }).returning();
    return created;
  });
  return toPublicWorkspace(row);
}

/* ------------------------------------------------------- using a connection */

async function resolveCredentials(row: BaserowConnectionRow): Promise<{ origin: string; auth: ParsedAuth } | null> {
  const [stored] = await providerRows(db, [row.providerKey]);
  if (!stored?.encrypted) return null;
  const described = describeStored(row.storage, stored.config as Record<string, unknown>);
  if (!described.originAllowed) return null;
  const auth = decryptAuth(row.storage, stored.config as Record<string, unknown>, stored.encrypted);
  return auth ? { origin: described.origin, auth } : null;
}

/**
 * The connection that serves a workspace purpose: the one assigned to it;
 * otherwise, for Social Media, Social's own connection; otherwise the
 * organization default. Null when none is usable.
 */
export async function connectionForPurpose(purpose: BaserowWorkspacePurpose): Promise<PublicConnection | null> {
  await ensureBaserowConnections();
  const [assigned] = purpose === "custom" ? [] : await db.select({ connectionId: baserowWorkspaces.connectionId }).from(baserowWorkspaces)
    .where(and(inOrg(baserowWorkspaces), eq(baserowWorkspaces.purpose, purpose)));
  const rows = await db.select().from(baserowConnections).where(and(inOrg(baserowConnections), isNull(baserowConnections.disconnectedAt)));
  const chosen = (assigned && rows.find((r) => r.id === assigned.connectionId))
    ?? (purpose === "social" ? rows.find((r) => r.purpose === "social") : undefined)
    ?? rows.find((r) => r.isDefault);
  if (!chosen) return null;
  const [connection] = await toPublic([chosen]);
  return connection;
}

/** A ready client for one connection, for server code only (Phase 2 onwards). Credentials go only to the connection's own origin. */
export async function baserowClientFor(id: string, options: Options & { timeoutMs?: number } = {}): Promise<BaserowClient> {
  const row = await connectionRow(id);
  if (row.disconnectedAt) throw new BaserowConnectionError("This connection is disconnected.", 409);
  const resolved = await resolveCredentials(row);
  if (!resolved) throw new BaserowConnectionError("The stored credentials could not be read. Enter them again.", 409);
  return baserowClient(resolved.origin, resolved.auth, { fetch: options.fetch, timeoutMs: options.timeoutMs });
}

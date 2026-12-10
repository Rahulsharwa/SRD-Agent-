import "server-only";

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { isSocialPlatform, PLATFORMS, type SocialAccountView, type SocialPlatform } from "./contract";
import { safeMessage } from "./redact";
import { socialAccounts, socialDispatches } from "./schema";
import { loadSocialSettings, saveZernioProfile, SocialSettingsError, zernioCredentials } from "./settings.server";
import { enqueueSync } from "./outbox.server";
import { ZernioError, zernioClient, type FetchLike, type ZernioAccount, type ZernioClient } from "./zernio";

/**
 * Social accounts, authorized through Zernio's connect flow
 * (GET /v1/connect/{platform} → authUrl; the browser comes back to our
 * redirect_url with accountId and username). We never trust those query
 * parameters alone: the callback re-reads the profile's accounts from Zernio
 * and keeps the one that matches the platform. Test only reads health
 * (GET /v1/accounts/health) — it never posts.
 */

export function toAccountView(row: typeof socialAccounts.$inferSelect): SocialAccountView {
  return {
    id: row.id, platform: row.platform, zernioAccountId: row.zernioAccountId, username: row.username, displayName: row.displayName,
    status: row.disconnectedAt ? "disconnected" : row.status, isDefault: row.isDefault,
    lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null, lastCheckMessage: row.lastCheckMessage,
  };
}

export async function listAccounts(): Promise<SocialAccountView[]> {
  const rows = await db.select().from(socialAccounts).where(inOrg(socialAccounts)).orderBy(asc(socialAccounts.platform), asc(socialAccounts.connectedAt));
  return rows.map(toAccountView);
}

async function client(fetchImpl?: FetchLike): Promise<ZernioClient> {
  const credentials = await zernioCredentials();
  if (!credentials) throw new SocialSettingsError("Connect Zernio first (Settings → Social Media).", 409);
  return zernioClient(credentials.apiKey, { fetch: fetchImpl });
}

/** The Zernio profile accounts connect into: the saved one, else Zernio's default (the first listed). */
export async function ensureProfile(zernio: ZernioClient): Promise<string> {
  const settings = await loadSocialSettings();
  if (settings.zernioProfileId) return settings.zernioProfileId;
  const profiles = await zernio.listProfiles();
  const profile = profiles.find((candidate) => candidate.isDefault) ?? profiles[0];
  if (!profile) throw new SocialSettingsError("The Zernio workspace has no profile. Create one in Zernio first.", 409);
  await saveZernioProfile(profile._id);
  return profile._id;
}

/* ------------------------------------------------------------- connect flow */

function stateKey(): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) throw new Error("BETTER_AUTH_SECRET is not set");
  return secret;
}

/** organization.platform.expiry.nonce, HMAC-signed: the callback must match the signed-in organization. */
export function signConnectState(organizationId: string, platform: SocialPlatform, now = Date.now()): string {
  const body = `${organizationId}.${platform}.${now + 15 * 60_000}.${randomBytes(9).toString("base64url")}`;
  const mac = createHmac("sha256", stateKey()).update(body).digest("base64url");
  return `${body}.${mac}`;
}

export function verifyConnectState(state: string, organizationId: string, now = Date.now()): SocialPlatform | null {
  const parts = state.split(".");
  if (parts.length !== 5) return null;
  const [org, platform, expiry, nonce, mac] = parts;
  const expected = createHmac("sha256", stateKey()).update(`${org}.${platform}.${expiry}.${nonce}`).digest();
  const given = Buffer.from(mac, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  if (org !== organizationId || Number(expiry) < now || !isSocialPlatform(platform)) return null;
  return platform;
}

export function appOrigin(): string {
  const origin = process.env.BETTER_AUTH_URL ?? process.env.NEXT_PUBLIC_APP_URL;
  if (!origin) throw new SocialSettingsError("Set BETTER_AUTH_URL (the app's public URL) before connecting accounts.", 500);
  return new URL(origin).origin;
}

export async function startConnect(platform: SocialPlatform, fetchImpl?: FetchLike): Promise<string> {
  const zernio = await client(fetchImpl);
  const profileId = await ensureProfile(zernio);
  const state = signConnectState(currentOrganizationId(), platform);
  const redirect = `${appOrigin()}/api/social/accounts/callback?state=${encodeURIComponent(state)}`;
  try {
    return await zernio.connectUrl(platform, profileId, redirect);
  } catch (error) {
    throw new SocialSettingsError(error instanceof ZernioError ? error.message : "Zernio could not start the connection.", 502);
  }
}

function accountProfileId(account: ZernioAccount): string | null {
  if (typeof account.profileId === "string") return account.profileId;
  return account.profileId?._id ?? null;
}

/** Completes a connect: keeps the account only if Zernio lists it under our profile for that platform. */
export async function completeConnect(platform: SocialPlatform, accountId: string | null, fetchImpl?: FetchLike): Promise<SocialAccountView> {
  const zernio = await client(fetchImpl);
  const profileId = await ensureProfile(zernio);
  const accounts = (await zernio.listAccounts(profileId)).filter((account) => account.platform === platform);
  const account = (accountId ? accounts.find((candidate) => candidate._id === accountId) : null) ?? (accounts.length === 1 ? accounts[0] : null);
  if (!account) throw new SocialSettingsError(`Zernio does not list that ${PLATFORMS[platform].label} account under this workspace's profile.`, 400);
  const view = await upsertAccount(account, profileId);
  await testAccount(view.id, fetchImpl).catch(() => null);
  return (await getAccount(view.id)) ?? view;
}

/** A Zernio account id as Zernio prints it (e.g. 6aec328f4432153044779864). */
export function normalizeZernioAccountId(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const id = input.trim();
  return /^[A-Za-z0-9_-]{6,64}$/.test(id) ? id : null;
}

/**
 * Adds an account the person names by its Zernio account id (one already
 * authorized in Zernio), then tests it. The id is believed only if this
 * workspace's Zernio key lists it, on the same platform.
 */
export async function connectAccountById(platform: SocialPlatform, rawAccountId: unknown, fetchImpl?: FetchLike): Promise<SocialAccountView> {
  const accountId = normalizeZernioAccountId(rawAccountId);
  if (!accountId) throw new SocialSettingsError("Enter the Zernio account ID (letters and digits, e.g. 6aec328f4432153044779864).", 400);
  const zernio = await client(fetchImpl);
  const profileId = await ensureProfile(zernio);
  let accounts: ZernioAccount[];
  try {
    accounts = await zernio.listAccounts();
  } catch (error) {
    throw new SocialSettingsError(error instanceof ZernioError ? error.message : "Could not reach Zernio.", 502);
  }
  const account = accounts.find((candidate) => candidate._id === accountId);
  if (!account) throw new SocialSettingsError(`Zernio does not list an account with ID ${accountId} for this API key.`, 404);
  if (account.platform !== platform) {
    const actual = isSocialPlatform(account.platform) ? PLATFORMS[account.platform].label : account.platform;
    throw new SocialSettingsError(`Account ${accountId} is a ${actual} account, not ${PLATFORMS[platform].label}.`, 400);
  }
  const view = await upsertAccount(account, profileId);
  return testAccount(view.id, fetchImpl);
}

async function upsertAccount(account: ZernioAccount, profileId: string): Promise<SocialAccountView> {
  const platform = account.platform as SocialPlatform;
  const [existingDefault] = await db.select({ id: socialAccounts.id }).from(socialAccounts)
    .where(and(inOrg(socialAccounts), eq(socialAccounts.platform, platform), eq(socialAccounts.isDefault, true), isNull(socialAccounts.disconnectedAt))).limit(1);
  const [row] = await db.insert(socialAccounts).values({
    organizationId: currentOrganizationId(), platform, zernioAccountId: account._id, zernioProfileId: accountProfileId(account) ?? profileId,
    username: account.username ?? null, displayName: account.displayName ?? null, status: account.isActive === false ? "needs_reconnect" : "active",
    isDefault: !existingDefault,
  }).onConflictDoUpdate({
    target: [socialAccounts.organizationId, socialAccounts.zernioAccountId],
    set: {
      username: account.username ?? null, displayName: account.displayName ?? null, status: account.isActive === false ? "needs_reconnect" : "active",
      disconnectedAt: null, connectedAt: new Date(), updatedAt: new Date(),
    },
  }).returning();
  return toAccountView(row);
}

/** Pulls the profile's accounts from Zernio (supported platforms only). */
export async function syncAccounts(fetchImpl?: FetchLike): Promise<SocialAccountView[]> {
  const zernio = await client(fetchImpl);
  const profileId = await ensureProfile(zernio);
  for (const account of await zernio.listAccounts(profileId)) {
    if (isSocialPlatform(account.platform)) await upsertAccount(account, profileId);
  }
  return listAccounts();
}

export async function getAccount(id: string): Promise<SocialAccountView | null> {
  const [row] = await db.select().from(socialAccounts).where(and(inOrg(socialAccounts), eq(socialAccounts.id, id))).limit(1);
  return row ? toAccountView(row) : null;
}

/** Authorization status only: GET /v1/accounts/health. Never publishes. */
export async function testAccount(id: string, fetchImpl?: FetchLike): Promise<SocialAccountView> {
  const [row] = await db.select().from(socialAccounts).where(and(inOrg(socialAccounts), eq(socialAccounts.id, id))).limit(1);
  if (!row) throw new SocialSettingsError("Account not found.", 404);
  if (row.disconnectedAt) throw new SocialSettingsError("This account is disconnected. Reconnect it first.", 409);
  const zernio = await client(fetchImpl);
  let status: typeof row.status;
  let message: string;
  try {
    const health = await zernio.accountsHealth({ profileId: row.zernioProfileId ?? undefined, platform: row.platform });
    const entry = health.find((candidate) => candidate.accountId === row.zernioAccountId);
    if (!entry) {
      status = "error";
      message = "Zernio no longer lists this account. Reconnect it.";
    } else if (entry.needsReconnect || entry.tokenValid === false) {
      status = "needs_reconnect";
      message = entry.issues?.length ? safeMessage(entry.issues.join("; ")) : "Authorization expired. Reconnect it.";
    } else if (entry.canPost === false) {
      status = "error";
      message = entry.issues?.length ? safeMessage(entry.issues.join("; ")) : "Zernio reports this account cannot post.";
    } else {
      status = "active";
      message = entry.status === "warning" && entry.issues?.length ? `Can post. ${safeMessage(entry.issues.join("; "))}` : "Authorized and able to post.";
    }
  } catch (error) {
    status = row.status;
    message = error instanceof ZernioError ? error.message : "Could not reach Zernio.";
  }
  const [updated] = await db.update(socialAccounts).set({ status, lastCheckedAt: new Date(), lastCheckMessage: message, updatedAt: new Date() })
    .where(and(inOrg(socialAccounts), eq(socialAccounts.id, id))).returning();
  return toAccountView(updated);
}

/**
 * Disconnect: removes the account from Zernio, marks it disconnected and
 * cancels its dispatches that have not started publishing.
 */
export async function disconnectAccount(id: string, fetchImpl?: FetchLike): Promise<SocialAccountView> {
  const [row] = await db.select().from(socialAccounts).where(and(inOrg(socialAccounts), eq(socialAccounts.id, id))).limit(1);
  if (!row) throw new SocialSettingsError("Account not found.", 404);
  const zernio = await client(fetchImpl);
  try {
    await zernio.deleteAccount(row.zernioAccountId);
  } catch (error) {
    if (!(error instanceof ZernioError && error.status === 404)) {
      throw new SocialSettingsError(error instanceof ZernioError ? error.message : "Zernio could not disconnect the account.", 502);
    }
  }
  const cancelled = await db.transaction(async (tx) => {
    await tx.update(socialAccounts).set({ status: "disconnected", isDefault: false, disconnectedAt: new Date(), updatedAt: new Date() })
      .where(and(inOrg(socialAccounts), eq(socialAccounts.id, id)));
    const rows = await tx.update(socialDispatches).set({ status: "cancelled", lastError: "The account was disconnected.", scheduledFor: null, updatedAt: new Date() })
      .where(and(inOrg(socialDispatches), eq(socialDispatches.socialAccountId, id), inArray(socialDispatches.status, ["waiting_approval", "scheduled", "failed"])))
      .returning({ id: socialDispatches.id, tableId: socialDispatches.tableId, recordId: socialDispatches.recordId });
    for (const dispatch of rows) await enqueueSync(tx, dispatch);
    return rows.length;
  });
  const view = (await getAccount(id))!;
  return { ...view, lastCheckMessage: cancelled ? `Disconnected; ${cancelled} pending dispatch${cancelled === 1 ? "" : "es"} cancelled.` : "Disconnected." };
}

export async function setDefaultAccount(id: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx.select().from(socialAccounts).where(and(inOrg(socialAccounts), eq(socialAccounts.id, id))).limit(1);
    if (!row || row.disconnectedAt) throw new SocialSettingsError("Account not found.", 404);
    await tx.update(socialAccounts).set({ isDefault: false }).where(and(inOrg(socialAccounts), eq(socialAccounts.platform, row.platform)));
    await tx.update(socialAccounts).set({ isDefault: true, updatedAt: new Date() }).where(and(inOrg(socialAccounts), eq(socialAccounts.id, id)));
  });
}

/** Account health from an account.* webhook. */
export async function markAccountByZernioId(zernioAccountId: string, status: "active" | "needs_reconnect", message: string) {
  await db.update(socialAccounts).set({ status, lastCheckMessage: message, lastCheckedAt: new Date(), updatedAt: sql`now()` })
    .where(and(inOrg(socialAccounts), eq(socialAccounts.zernioAccountId, zernioAccountId), isNull(socialAccounts.disconnectedAt)));
}

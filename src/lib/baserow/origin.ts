/**
 * Which Baserow instances AgentSDR may send credentials to. Pure; the one
 * allow-list shared by the Baserow connections registry, Social Media and the
 * Imported Leads provider (they used to keep two copies).
 *
 * Allowed: Baserow Cloud (https://api.baserow.io), a local instance only
 * when BASEROW_LOCAL_ORIGIN names one (there is no localhost default any more:
 * the local Docker Baserow was retired for Cloud on 12 Dec 2026) and any
 * origin listed in BASEROW_ALLOWED_ORIGINS (comma-separated, exact origins). The value must
 * be a bare origin: no path, query, fragment or embedded user/password, so a
 * credential can only ever reach the host the admin chose and the server
 * allows.
 */

export const BASEROW_CLOUD_ORIGIN = "https://api.baserow.io";

export type BaserowDeployment = "cloud" | "self_hosted";

export function allowedBaserowOrigins(env: Record<string, string | undefined> = process.env): Set<string> {
  return new Set([
    BASEROW_CLOUD_ORIGIN,
    ...(env.BASEROW_LOCAL_ORIGIN?.trim() ? [env.BASEROW_LOCAL_ORIGIN.trim().replace(/\/+$/, "")] : []),
    ...(env.BASEROW_ALLOWED_ORIGINS ?? "").split(",").map((origin) => origin.trim().replace(/\/+$/, "")).filter(Boolean),
  ]);
}

export type OriginResult = { ok: true; origin: string; deployment: BaserowDeployment } | { ok: false; reason: "invalid" | "not_allowed" };

/** Normalizes "https://api.baserow.io/" → "https://api.baserow.io" and checks it against the allow-list. */
export function parseBaserowOrigin(value: unknown, env: Record<string, string | undefined> = process.env): OriginResult {
  if (typeof value !== "string" || !value.trim() || value.length > 512) return { ok: false, reason: "invalid" };
  let url: URL;
  try {
    url = new URL(value.trim().replace(/\/+$/, "") + "/");
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, reason: "invalid" };
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return { ok: false, reason: "not_allowed" };
  if (!allowedBaserowOrigins(env).has(url.origin)) return { ok: false, reason: "not_allowed" };
  return { ok: true, origin: url.origin, deployment: url.origin === BASEROW_CLOUD_ORIGIN ? "cloud" : "self_hosted" };
}

export const ORIGIN_MESSAGES = {
  invalid: "Enter a valid Baserow URL.",
  not_allowed: "Use https://api.baserow.io, the local Baserow, or an instance listed in BASEROW_ALLOWED_ORIGINS.",
} as const;

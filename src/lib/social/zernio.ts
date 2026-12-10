import { safeMessage } from "./redact";
import type { SocialPlatform } from "./contract";

/**
 * Zernio API v1 transport (https://docs.zernio.com). Every endpoint and
 * payload here is taken from Zernio's own documentation, read 10 Dec 2026:
 *
 *   Auth        Authorization: Bearer <key>, never in a URL      (Create an API key)
 *   Base URL    https://zernio.com/api, paths under /v1         (SDK configuration)
 *   Profiles    GET  /v1/profiles                                (Profiles)
 *   Accounts    GET  /v1/accounts?profileId=…                     (List accounts)
 *               GET  /v1/accounts/health?profileId=&platform=     (Account health)
 *               DELETE /v1/accounts/{accountId}                   (v1→v2 route map)
 *   Connect     GET  /v1/connect/{platform}?profileId=&redirect_url= → { authUrl }; the
 *               browser returns to redirect_url with accountId & username   (Connecting accounts)
 *   Posts       POST /v1/posts  (Idempotency-Key header; publishNow → 201 all published,
 *               207 some failed; 409 duplicate_content with details.existingPostId)
 *               GET  /v1/posts/{postId}; POST /v1/posts/{postId}/retry
 *   Analytics   GET  /v1/analytics?postId=…                       (v1→v2 route map)
 *   Webhooks    X-Zernio-Signature = hex HMAC-SHA256(raw body, secret); dedupe on `id`
 *   Rate limits 429 with Retry-After                              (Rate limits)
 *
 * API v1 is deprecated, supported until 7 Mar 2027; v2 lives at
 * https://api.zernio.com/v2 (docs: "Migrate SDKs and MCP to v2"). The calls
 * are isolated here so that move touches one file.
 *
 * `fetch` is injectable: tests pass a mock, so no test reaches Zernio.
 */

export const ZERNIO_BASE_URL = "https://zernio.com/api";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class ZernioError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly code: string | null,
    /** The request certainly created nothing (a 4xx rejection); a retry cannot duplicate. */
    readonly definitive: boolean,
    readonly retryAfterSeconds: number | null = null,
    readonly details: Record<string, unknown> | null = null,
  ) {
    super(message);
    this.name = "ZernioError";
  }
}

export type ZernioAccount = {
  _id: string;
  platform: string;
  username?: string | null;
  displayName?: string | null;
  isActive?: boolean;
  profileId?: string | { _id?: string } | null;
};

export type ZernioAccountHealth = {
  accountId: string;
  platform?: string;
  username?: string;
  status?: string;
  canPost?: boolean;
  tokenValid?: boolean;
  needsReconnect?: boolean;
  issues?: string[];
};

export type ZernioPostPlatform = {
  platform?: string;
  accountId?: string | { _id?: string };
  status?: string;
  platformPostId?: string;
  platformPostUrl?: string;
  publishedAt?: string;
  errorMessage?: string;
  errorCategory?: string;
  errorSource?: string;
};

export type ZernioPost = {
  _id?: string;
  id?: string;
  status?: string;
  publishedAt?: string;
  platforms?: ZernioPostPlatform[];
};

export type CreatePostBody = {
  content: string;
  mediaItems?: { type: "image" | "video"; url: string }[];
  platforms: { platform: SocialPlatform; accountId: string; platformSpecificData?: Record<string, unknown> }[];
  publishNow: true;
};

export type ZernioClient = ReturnType<typeof zernioClient>;

export function zernioClient(apiKey: string, options: { fetch?: FetchLike; baseUrl?: string; timeoutMs?: number } = {}) {
  const doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const base = (options.baseUrl ?? ZERNIO_BASE_URL).replace(/\/+$/, "");

  async function request<T>(method: string, path: string, init: { query?: Record<string, string | undefined>; body?: unknown; idempotencyKey?: string } = {}): Promise<{ status: number; body: T }> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(init.query ?? {})) if (value !== undefined && value !== "") query.set(key, value);
    const url = `${base}${path}${query.size ? `?${query}` : ""}`;
    const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}`, Accept: "application/json" };
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    if (init.idempotencyKey) headers["Idempotency-Key"] = init.idempotencyKey;

    let response: Response;
    try {
      response = await doFetch(url, {
        method, headers, body: init.body === undefined ? undefined : JSON.stringify(init.body),
        cache: "no-store", redirect: "error", signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
      });
    } catch {
      // A timeout after sending may still have created something: not definitive.
      throw new ZernioError("Zernio did not respond in time.", null, "network", false);
    }
    const text = await response.text().catch(() => "");
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (response.ok) return { status: response.status, body: body as T };

    const envelope = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const nested = envelope.error && typeof envelope.error === "object" ? (envelope.error as Record<string, unknown>) : null;
    const code = typeof envelope.code === "string" ? envelope.code : typeof nested?.code === "string" ? nested.code : null;
    const rawMessage = typeof envelope.error === "string" ? envelope.error : typeof nested?.message === "string" ? nested.message : typeof envelope.message === "string" ? envelope.message : "";
    const details = (envelope.details && typeof envelope.details === "object" ? envelope.details : nested?.details && typeof nested.details === "object" ? nested.details : null) as Record<string, unknown> | null;
    const retryAfter = Number(response.headers.get("retry-after"));
    const status = response.status;
    const summary = status === 401 || status === 403
      ? "Zernio rejected the API key (or it lacks permission for this call)."
      : status === 429
        ? "Zernio rate limit reached; retrying after the wait it asked for."
        : `Zernio answered HTTP ${status}${code ? ` (${code})` : ""}${rawMessage ? `: ${rawMessage}` : ""}`;
    // 4xx other than 408/429 means the request was refused as a whole.
    const definitive = status >= 400 && status < 500 && status !== 408 && status !== 429;
    throw new ZernioError(safeMessage(summary, [apiKey]), status, code, definitive, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null, details);
  }

  return {
    async listProfiles() {
      const { body } = await request<{ profiles?: { _id: string; name?: string; isDefault?: boolean }[] }>("GET", "/v1/profiles");
      return body?.profiles ?? [];
    },
    async listAccounts(profileId?: string) {
      const { body } = await request<{ accounts?: ZernioAccount[] }>("GET", "/v1/accounts", { query: { profileId } });
      return body?.accounts ?? [];
    },
    /** Authorization status only — never posts anything. */
    async accountsHealth(query: { profileId?: string; platform?: string }) {
      const { body } = await request<{ accounts?: ZernioAccountHealth[] }>("GET", "/v1/accounts/health", { query });
      return body?.accounts ?? [];
    },
    async connectUrl(platform: SocialPlatform, profileId: string, redirectUrl: string) {
      const { body } = await request<{ authUrl?: string }>("GET", `/v1/connect/${encodeURIComponent(platform)}`, { query: { profileId, redirect_url: redirectUrl } });
      if (!body?.authUrl || !/^https:\/\//.test(body.authUrl)) throw new ZernioError("Zernio did not return an authorization URL.", null, "no_auth_url", true);
      return body.authUrl;
    },
    async deleteAccount(accountId: string) {
      await request("DELETE", `/v1/accounts/${encodeURIComponent(accountId)}`);
    },
    async createPost(body: CreatePostBody, idempotencyKey: string) {
      return request<{ post?: ZernioPost; message?: string }>("POST", "/v1/posts", { body, idempotencyKey });
    },
    async getPost(postId: string) {
      const { body } = await request<{ post?: ZernioPost } & ZernioPost>("GET", `/v1/posts/${encodeURIComponent(postId)}`);
      return body?.post ?? body;
    },
    async retryPost(postId: string) {
      return request<{ post?: ZernioPost }>("POST", `/v1/posts/${encodeURIComponent(postId)}/retry`);
    },
    /** POST /v1/webhooks/settings: one endpoint, filtered by event, signed with `secret`. */
    async registerWebhook(url: string, events: readonly string[], secret: string) {
      const { body } = await request<{ webhook?: { _id?: string; isActive?: boolean } }>("POST", "/v1/webhooks/settings", {
        body: { name: "agentsdr-social", url, events, secret },
      });
      return body?.webhook ?? null;
    },
    async postAnalytics(postId: string) {
      const { body } = await request<unknown>("GET", "/v1/analytics", { query: { postId } });
      return body;
    },
  };
}

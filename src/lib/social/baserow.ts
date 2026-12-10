import { createHash } from "node:crypto";
import { safeMessage } from "./redact";
import type { BaserowField, BaserowRow } from "./mapping";
import { baserowFiltersParam, type RowFilter } from "./rowFilter";
import type { FetchLike } from "./zernio";

/**
 * Baserow REST transport for the social content table (a separate connection
 * from the Imported Leads CRM's, Settings → Social Media). Two ways in, as in
 * n8n's Baserow credentials:
 *  - a database token (`Authorization: Token …`), the recommended one;
 *  - the account's email and password, exchanged for a short-lived JWT
 *    (POST /api/user/token-auth/, `Authorization: JWT …`), which also lets
 *    us show database names (GET /api/applications/).
 * `user_field_names=true` everywhere so rows are keyed by field name,
 * matching the explicit mapping (mapping.ts).
 *
 * Reads never modify anything. Writes are only ever row PATCHes of mapped
 * review fields and creates/patches in the optional dispatch table, and they
 * go through the outbox (outbox.ts), never inline with a user action.
 *
 * `fetch` is injectable for tests.
 */

export class BaserowError extends Error {
  constructor(message: string, readonly status: number | null) {
    super(message);
    this.name = "BaserowError";
  }
}

/** Same allow-list as the Imported Leads connection: api.baserow.io, the local instance, BASEROW_ALLOWED_ORIGINS. */
export function socialBaserowOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim().replace(/\/+$/, "") + "/");
  } catch {
    throw new BaserowError("Enter a valid Baserow URL.", null);
  }
  const allowed = new Set([
    "https://api.baserow.io",
    process.env.BASEROW_LOCAL_ORIGIN ?? "http://localhost:8080",
    ...(process.env.BASEROW_ALLOWED_ORIGINS ?? "").split(",").map((origin) => origin.trim()).filter(Boolean),
  ]);
  if (!allowed.has(url.origin) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new BaserowError("Use https://api.baserow.io, the local Baserow, or an instance listed in BASEROW_ALLOWED_ORIGINS.", null);
  }
  return url.origin;
}

export type BaserowTableRef = { id: number; name: string; databaseId: number; databaseName: string | null };
export type SocialBaserow = ReturnType<typeof socialBaserow>;
export type BaserowAuth = { kind: "token"; token: string } | { kind: "password"; email: string; password: string };

/** JWTs live 10 minutes in Baserow; reuse one for 8 across client instances. */
const jwtCache = new Map<string, { jwt: string; expiresAt: number }>();
const JWT_REUSE_MS = 8 * 60_000;

export function socialBaserow(origin: string, authInput: BaserowAuth | string, options: { fetch?: FetchLike; timeoutMs?: number } = {}) {
  const base = socialBaserowOrigin(origin);
  const auth: BaserowAuth = typeof authInput === "string" ? { kind: "token", token: authInput } : authInput;
  const secrets = auth.kind === "token" ? [auth.token] : [auth.password];
  const doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const timeout = () => AbortSignal.timeout(options.timeoutMs ?? 15_000);
  const cacheKey = auth.kind === "password" ? createHash("sha256").update(`${base}\u0000${auth.email}\u0000${auth.password}`).digest("hex") : "";

  async function login(): Promise<string> {
    if (auth.kind !== "password") throw new Error("unreachable");
    const cached = jwtCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.jwt;
    let response: Response;
    try {
      response = await doFetch(`${base}/api/user/token-auth/`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ email: auth.email, username: auth.email, password: auth.password }),
        cache: "no-store", redirect: "error", signal: timeout(),
      });
    } catch {
      throw new BaserowError("Baserow did not respond.", null);
    }
    if (!response.ok) {
      throw new BaserowError(response.status === 400 || response.status === 401
        ? "Baserow rejected that email and password."
        : `Baserow sign-in answered HTTP ${response.status}.`, response.status);
    }
    const body = (await response.json().catch(() => null)) as { access_token?: string; token?: string } | null;
    const jwt = body?.access_token ?? body?.token;
    if (!jwt) throw new BaserowError("Baserow sign-in returned no token.", response.status);
    jwtCache.set(cacheKey, { jwt, expiresAt: Date.now() + JWT_REUSE_MS });
    return jwt;
  }

  async function authorization(): Promise<string> {
    return auth.kind === "token" ? `Token ${auth.token}` : `JWT ${await login()}`;
  }

  /** `path` is relative to /api/ (e.g. "database/rows/table/1/"). */
  async function call<T>(method: string, path: string, body?: unknown, retried = false): Promise<T> {
    let response: Response;
    try {
      response = await doFetch(`${base}/api/${path}`, {
        method,
        headers: { Authorization: await authorization(), Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: "no-store", redirect: "error", signal: timeout(),
      });
    } catch (error) {
      if (error instanceof BaserowError) throw error;
      throw new BaserowError("Baserow did not respond.", null);
    }
    if (response.status === 401 && auth.kind === "password" && !retried) {
      jwtCache.delete(cacheKey); // expired early: sign in once more
      return call<T>(method, path, body, true);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const status = response.status;
      const message = status === 401 || status === 403
        ? auth.kind === "token"
          ? "Baserow rejected the token or it lacks permission for this table."
          : "Baserow rejected the sign-in or the account lacks permission for this table."
        : status === 404
          ? "Baserow could not find that table or row."
          : `Baserow answered HTTP ${status}${text ? `: ${text.slice(0, 200)}` : ""}`;
      throw new BaserowError(safeMessage(message, secrets), status);
    }
    if (response.status === 204) return undefined as T;
    return (await response.json().catch(() => {
      throw new BaserowError("Baserow returned an unexpected response.", response.status);
    })) as T;
  }

  const request = <T>(method: string, path: string, body?: unknown) => call<T>(method, `database/${path}`, body);

  return {
    origin: base,
    authKind: auth.kind,
    /** Validates the token, or signs in with the email and password; read-only. */
    async checkToken() {
      if (auth.kind === "token") await request<unknown>("GET", "tokens/check/");
      else await login();
    },
    /** Every table the credentials can read, with its database (named only when signed in with a password). */
    async tables(): Promise<BaserowTableRef[]> {
      if (auth.kind === "token") {
        const rows = await request<{ id: number; name: string; database_id: number }[]>("GET", "tables/all-tables/");
        return (rows ?? []).map(({ id, name, database_id }) => ({ id, name, databaseId: database_id, databaseName: null }));
      }
      const apps = await call<{ id: number; name: string; type: string; tables?: { id: number; name: string }[] }[]>("GET", "applications/");
      return (apps ?? []).filter((app) => app.type === "database")
        .flatMap((app) => (app.tables ?? []).map((t) => ({ id: t.id, name: t.name, databaseId: app.id, databaseName: app.name })));
    },
    async fields(tableId: number): Promise<BaserowField[]> {
      return (await request<BaserowField[]>("GET", `fields/table/${tableId}/`)) ?? [];
    },
    /** One page of rows; `filter` (rowFilter.ts) is applied by Baserow. */
    async rows(tableId: number, page = 1, size = 100, filter?: RowFilter | null): Promise<{ count: number; next: string | null; results: BaserowRow[] }> {
      const query = new URLSearchParams({ user_field_names: "true", page: String(page), size: String(size) });
      const filters = baserowFiltersParam(filter);
      if (filters) query.set("filters", filters);
      return request("GET", `rows/table/${tableId}/?${query}`);
    },
    async allRows(tableId: number, limit = 1000, filter?: RowFilter | null): Promise<BaserowRow[]> {
      const out: BaserowRow[] = [];
      for (let page = 1; out.length < limit; page++) {
        const batch = await this.rows(tableId, page, 200, filter);
        out.push(...batch.results);
        if (!batch.next) break;
      }
      return out.slice(0, limit);
    },
    async row(tableId: number, rowId: number): Promise<BaserowRow> {
      return request("GET", `rows/table/${tableId}/${rowId}/?user_field_names=true`);
    },
    async patchRow(tableId: number, rowId: number, values: Record<string, unknown>): Promise<BaserowRow> {
      return request("PATCH", `rows/table/${tableId}/${rowId}/?user_field_names=true`, values);
    },
    async createRow(tableId: number, values: Record<string, unknown>): Promise<BaserowRow> {
      return request("POST", `rows/table/${tableId}/?user_field_names=true`, values);
    },
    /** Rows whose `fieldName` equals `value` exactly. */
    async findRows(tableId: number, fieldName: string, value: string): Promise<BaserowRow[]> {
      const filters = JSON.stringify({ filter_type: "AND", filters: [{ field: fieldName, type: "equal", value }] });
      const query = new URLSearchParams({ user_field_names: "true", size: "5", filters });
      const result = await request<{ results: BaserowRow[] }>("GET", `rows/table/${tableId}/?${query}`);
      return result?.results ?? [];
    },
  };
}

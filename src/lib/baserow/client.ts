import { createHash } from "node:crypto";
import { safeMessage } from "@/lib/social/redact";
import type { BaserowField, BaserowRow } from "@/lib/social/mapping";
import { baserowFiltersParam, type RowFilter } from "@/lib/social/rowFilter";
import { ORIGIN_MESSAGES, parseBaserowOrigin } from "./origin";

/**
 * The one Baserow REST client (Phase 1 of docs/baserow-cloud/plan.md). Every
 * Baserow connection — the organization's own connections
 * (connections.server.ts), Social Media's content table — builds its client
 * here. Two ways in, as in n8n's Baserow credentials:
 *  - a database token (`Authorization: Token …`), the recommended one;
 *  - the account's email and password, exchanged for a short-lived JWT
 *    (POST /api/user/token-auth/, `Authorization: JWT …`), which also lets
 *    us list databases (GET /api/applications/) and, from Phase 2, change
 *    structure.
 * `user_field_names=true` everywhere so rows are keyed by field name.
 *
 * Credentials go only to the origin the client was built for, which must
 * pass the allow-list (origin.ts); redirects are refused, so a token is never
 * replayed to another host. Error messages are redacted (no token, password
 * or raw body beyond 200 redacted characters).
 *
 * `fetch` is injectable for tests. Moved from src/lib/social/baserow.ts,
 * which re-exports it unchanged.
 */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class BaserowError extends Error {
  constructor(message: string, readonly status: number | null, readonly retryAfterSeconds: number | null = null) {
    super(message);
    this.name = "BaserowError";
  }
}

/**
 * The sync's own limits refused the request before it was sent (plan §7): the
 * quota group's circuit is open, or all its slots are busy. Nothing reached
 * Baserow, so this is never an uncertain write.
 */
export class BaserowLimitError extends BaserowError {
  constructor(message: string, readonly reason: "circuit_open" | "busy", readonly retryInMs: number) {
    super(message, null);
    this.name = "BaserowLimitError";
  }
}

/** Retry-After in seconds (a number of seconds or an HTTP date), or null. */
export function retryAfterSeconds(value: string | null, now = Date.now()): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds : null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, Math.round((at - now) / 1000));
}

/** Throws BaserowError unless `value` is an allowed Baserow origin (origin.ts). */
export function baserowOriginOrThrow(value: string): string {
  const result = parseBaserowOrigin(value);
  if (!result.ok) throw new BaserowError(ORIGIN_MESSAGES[result.reason], null);
  return result.origin;
}

export type BaserowTableRef = { id: number; name: string; databaseId: number; databaseName: string | null };
export type BaserowWorkspaceRef = { id: number; name: string };
export type BaserowDatabaseRef = { id: number; name: string; workspaceId: number | null; workspaceName: string | null; tables: { id: number; name: string }[] };
/** A field as Baserow describes it (GET fields/table/:id/), with the type options the structure check reads. */
export type BaserowFieldDetail = Omit<BaserowField, "select_options"> & {
  number_decimal_places?: number;
  link_row_table_id?: number | null;
  link_row_multiple_relationships?: boolean;
  select_options?: { id: number; value: string; color?: string }[];
};
export type BaserowClient = ReturnType<typeof baserowClient>;
export type BaserowAuth = { kind: "token"; token: string } | { kind: "password"; email: string; password: string };

/** JWTs live 10 minutes in Baserow; reuse one for 8 across client instances. */
const jwtCache = new Map<string, { jwt: string; expiresAt: number }>();
const JWT_REUSE_MS = 8 * 60_000;

export function baserowClient(origin: string, authInput: BaserowAuth | string, options: { fetch?: FetchLike; timeoutMs?: number } = {}) {
  const base = baserowOriginOrThrow(origin);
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
      // Baserow refuses a wrong password with 400 ERROR_INVALID_CREDENTIALS. It is an authentication failure
      // (the sync blocks and waits for new credentials), never a bad value to dead-letter: report it as 401.
      const refused = response.status === 400 || response.status === 401;
      throw new BaserowError(refused ? "Baserow rejected that email and password." : `Baserow sign-in answered HTTP ${response.status}.`, refused ? 401 : response.status);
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
      throw new BaserowError(safeMessage(message, secrets), status, retryAfterSeconds(response.headers.get("retry-after")));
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
    async fields(tableId: number): Promise<BaserowFieldDetail[]> {
      return (await request<BaserowFieldDetail[]>("GET", `fields/table/${tableId}/`)) ?? [];
    },

    /* Structure (Phase 2). Listing workspaces and databases, and every change
       below, needs a password connection: database tokens reach rows and
       field lists only. Nothing here deletes structure; deleteWorkspace below is offboarding's alone. */

    async workspaces(): Promise<BaserowWorkspaceRef[]> {
      const rows = await call<{ id: number; name: string }[]>("GET", "workspaces/");
      return (rows ?? []).map(({ id, name }) => ({ id, name }));
    },
    /** Databases (with their tables) in one workspace, or in every workspace the account can see. */
    async databases(workspaceId?: number): Promise<BaserowDatabaseRef[]> {
      const apps = await call<{ id: number; name: string; type: string; workspace?: { id: number; name: string } | null; tables?: { id: number; name: string }[] }[]>(
        "GET", workspaceId ? `applications/workspace/${workspaceId}/` : "applications/");
      return (apps ?? []).filter((app) => app.type === "database").map((app) => ({
        id: app.id, name: app.name, workspaceId: app.workspace?.id ?? workspaceId ?? null, workspaceName: app.workspace?.name ?? null,
        tables: (app.tables ?? []).map(({ id, name }) => ({ id, name })),
      }));
    },
    async createDatabase(workspaceId: number, name: string): Promise<{ id: number; name: string }> {
      const created = await call<{ id: number; name: string }>("POST", `applications/workspace/${workspaceId}/`, { name, type: "database" });
      return { id: created.id, name: created.name };
    },
    /** A table holding only its primary field (named `primaryName`, single line text) and no rows. */
    async createTable(databaseId: number, name: string, primaryName: string): Promise<{ id: number; name: string }> {
      const created = await request<{ id: number; name: string }>("POST", `tables/database/${databaseId}/`, { name, data: [[primaryName]], first_row_header: true });
      return { id: created.id, name: created.name };
    },
    async createField(tableId: number, spec: Record<string, unknown>): Promise<BaserowFieldDetail> {
      return request<BaserowFieldDetail>("POST", `fields/table/${tableId}/`, spec);
    },
    async updateField(fieldId: number, patch: Record<string, unknown>): Promise<BaserowFieldDetail> {
      return request<BaserowFieldDetail>("PATCH", `fields/${fieldId}/`, patch);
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
    /**
     * One page of rows sorted by a field (`-Field` for newest first), for the reconciler.
     * `null` keeps Baserow's own order (row order, then id), which is stable. The row id is
     * not a field: `order_by=id` is refused with ERROR_ORDER_BY_FIELD_NOT_FOUND.
     */
    async rowsSorted(tableId: number, orderBy: string | null, page = 1, size = 200): Promise<{ count: number; next: string | null; results: BaserowRow[] }> {
      const query = new URLSearchParams({ user_field_names: "true", page: String(page), size: String(size) });
      if (orderBy) query.set("order_by", orderBy);
      return request("GET", `rows/table/${tableId}/?${query}`);
    },
    async row(tableId: number, rowId: number): Promise<BaserowRow> {
      return request("GET", `rows/table/${tableId}/${rowId}/?user_field_names=true`);
    },
    async patchRow(tableId: number, rowId: number, values: Record<string, unknown>): Promise<BaserowRow> {
      return request("PATCH", `rows/table/${tableId}/${rowId}/?user_field_names=true`, values);
    },
    /** Up to 200 rows at once, each `{ id, ...values }` (user field names). */
    async updateRows(tableId: number, items: ({ id: number } & Record<string, unknown>)[]): Promise<BaserowRow[]> {
      const out = await request<{ items: BaserowRow[] }>("PATCH", `rows/table/${tableId}/batch/?user_field_names=true`, { items });
      return out.items;
    },
    async createRow(tableId: number, values: Record<string, unknown>): Promise<BaserowRow> {
      return request("POST", `rows/table/${tableId}/?user_field_names=true`, values);
    },
    async deleteRow(tableId: number, rowId: number): Promise<void> {
      await request<void>("DELETE", `rows/table/${tableId}/${rowId}/`);
    },
    /* Webhooks (Phase 7 sync): row events posted to AgentSDR. Need a password connection. */
    async createWebhook(tableId: number, spec: { url: string; name: string; headers: Record<string, string>; events: string[] }): Promise<{ id: number }> {
      const created = await request<{ id: number }>("POST", `webhooks/table/${tableId}/`, {
        url: spec.url, name: spec.name, request_method: "POST", headers: spec.headers,
        include_all_events: false, events: spec.events, use_user_field_names: true,
      });
      return { id: created.id };
    },
    async deleteWebhook(webhookId: number): Promise<void> {
      await request<void>("DELETE", `webhooks/${webhookId}/`);
    },
    /**
     * Offboarding only (src/lib/offboarding/), and only when the customer
     * authorized it: deletes a whole workspace (Baserow keeps it in its trash
     * for a while before removing it for good). Needs a password connection.
     */
    async deleteWorkspace(workspaceId: number): Promise<void> {
      await call<void>("DELETE", `workspaces/${workspaceId}/`);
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

import { safeMessage } from "./redact";
import type { BaserowField, BaserowRow } from "./mapping";
import type { FetchLike } from "./zernio";

/**
 * Baserow REST transport for the social content table (a separate connection
 * from the Imported Leads CRM's, Settings → Social Media). Database token in
 * `Authorization: Token …`; `user_field_names=true` everywhere so rows are
 * keyed by field name, matching the explicit mapping (mapping.ts).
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

export type BaserowTableRef = { id: number; name: string; databaseId: number };
export type SocialBaserow = ReturnType<typeof socialBaserow>;

export function socialBaserow(origin: string, token: string, options: { fetch?: FetchLike; timeoutMs?: number } = {}) {
  const base = socialBaserowOrigin(origin);
  const doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await doFetch(`${base}/api/database/${path}`, {
        method,
        headers: { Authorization: `Token ${token}`, Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: "no-store", redirect: "error", signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
      });
    } catch {
      throw new BaserowError("Baserow did not respond.", null);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const status = response.status;
      const message = status === 401 || status === 403
        ? "Baserow rejected the token or it lacks permission for this table."
        : status === 404
          ? "Baserow could not find that table or row."
          : `Baserow answered HTTP ${status}${text ? `: ${text.slice(0, 200)}` : ""}`;
      throw new BaserowError(safeMessage(message, [token]), status);
    }
    if (response.status === 204) return undefined as T;
    return (await response.json().catch(() => {
      throw new BaserowError("Baserow returned an unexpected response.", response.status);
    })) as T;
  }

  return {
    origin: base,
    /** Validates the token; read-only. */
    async checkToken() {
      await request<unknown>("GET", "tokens/check/");
    },
    async tables(): Promise<BaserowTableRef[]> {
      const rows = await request<{ id: number; name: string; database_id: number }[]>("GET", "tables/all-tables/");
      return (rows ?? []).map(({ id, name, database_id }) => ({ id, name, databaseId: database_id }));
    },
    async fields(tableId: number): Promise<BaserowField[]> {
      return (await request<BaserowField[]>("GET", `fields/table/${tableId}/`)) ?? [];
    },
    async rows(tableId: number, page = 1, size = 100): Promise<{ count: number; next: string | null; results: BaserowRow[] }> {
      const query = new URLSearchParams({ user_field_names: "true", page: String(page), size: String(size) });
      return request("GET", `rows/table/${tableId}/?${query}`);
    },
    async allRows(tableId: number, limit = 1000): Promise<BaserowRow[]> {
      const out: BaserowRow[] = [];
      for (let page = 1; out.length < limit; page++) {
        const batch = await this.rows(tableId, page, 200);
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

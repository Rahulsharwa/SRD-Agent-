/**
 * A stateful fake Baserow for the e2e scripts: workspaces, databases, tables,
 * fields, rows (by user field name, sortable and paged), webhooks, and
 * injectable failures. Shared by baserow-sync.ts and baserow-limits.ts.
 */
import type { BaserowFieldDetail } from "@/lib/baserow/client";

export type Row = { id: number } & Record<string, unknown>;
export type FakeField = BaserowFieldDetail & { tableId: number };
export type FakeTable = { id: number; name: string; databaseId: number; rows: Map<number, Row> };

/** A fake Baserow with structure, rows (user field names) and webhooks. */
/** `databaseToken`: also accepts `Token <databaseToken>` (a database token, as Imported Leads uses) for field and row calls. */
export function fakeBaserow(login: { email: string; password: string; token?: string; databaseToken?: string }) {
  let token = login.token ?? "jwt-sync";
  let sessions = 0;
  /** What Baserow does on a password change: every JWT issued so far stops working. */
  const revokeSessions = () => { token = `${login.token ?? "jwt-sync"}-${++sessions}`; };
  let nextId = 5000;
  const id = () => ++nextId;
  const workspaces: { id: number; name: string }[] = [];
  const databases: { id: number; name: string; workspaceId: number }[] = [];
  const tables: FakeTable[] = [];
  const fields: FakeField[] = [];
  const webhooks = new Map<number, { tableId: number; url: string; headers: Record<string, string>; events: string[] }>();
  const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
  /**
   * `lose`: drop the answer to the next row write, before or after it lands. `onWrite`: runs before a row write.
   * `fail`: answers the next N row requests (reads too) with this status and Retry-After. `delayMs`: holds
   * every row request this long; `inflight` / `maxInflight` count row requests open at once.
   */
  const state: {
    lose: "before" | "after" | null; onWrite: (() => Promise<void>) | null;
    fail: { status: number; times: number; retryAfter?: number } | null; delayMs: number; inflight: number; maxInflight: number;
  } = { lose: null, onWrite: null, fail: null, delayMs: 0, inflight: 0, maxInflight: 0 };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fieldOut = (f: FakeField): BaserowFieldDetail => { const out: Partial<FakeField> = { ...f }; delete out.tableId; return out as BaserowFieldDetail; };
  const dbOut = (d: (typeof databases)[number]) => ({
    id: d.id, name: d.name, type: "database", workspace: workspaces.find((w) => w.id === d.workspaceId),
    tables: tables.filter((t) => t.databaseId === d.id).map(({ id, name }) => ({ id, name })),
  });
  const tableFields = (tableId: number) => fields.filter((f) => f.tableId === tableId);

  function addField(tableId: number, spec: Record<string, unknown>) {
    const { has_related_field: related, select_options: options, ...rest } = spec as { has_related_field?: boolean; select_options?: { value: string; color: string }[] } & Record<string, unknown>;
    const field = { id: id(), tableId, primary: false, ...rest, ...(options ? { select_options: options.map((o) => ({ id: id(), value: o.value, color: o.color })) } : {}) } as FakeField;
    fields.push(field);
    if (field.type === "link_row" && related && field.link_row_table_id) {
      const self = tables.find((t) => t.id === tableId)!;
      fields.push({ id: id(), tableId: field.link_row_table_id, name: self.name, type: "link_row", primary: false, link_row_table_id: tableId, link_row_multiple_relationships: true });
    }
  }

  /** A field update, converting stored values the way Baserow does when the type changes (what cannot convert becomes empty). */
  function changeField(field: FakeField, patch: Record<string, unknown>) {
    const { select_options: options, name, ...rest } = patch as { select_options?: { id?: number; value: string; color: string }[]; name?: string } & Record<string, unknown>;
    const oldName = field.name;
    const oldType = field.type;
    Object.assign(field, rest);
    if (name) field.name = String(name);
    if (options) field.select_options = options.map((o) => ({ id: o.id ?? id(), value: o.value, color: o.color }));
    for (const table of tables.filter((t) => t.id === field.tableId)) {
      for (const row of table.rows.values()) {
        const value = row[oldName];
        if (oldName !== field.name) delete row[oldName];
        if (oldType === field.type) { row[field.name] = value; continue; }
        const text = value === null || value === undefined ? "" : typeof value === "object" && !Array.isArray(value) ? String((value as { value?: unknown }).value ?? "")
          : Array.isArray(value) ? value.map((v) => (typeof v === "object" ? String((v as { value?: unknown }).value ?? "") : String(v))).join(", ") : String(value);
        switch (field.type) {
          case "number": { const n = Number(text.trim()); row[field.name] = text.trim() && Number.isFinite(n) ? String(n) : null; break; }
          case "boolean": row[field.name] = ["true", "1", "yes", "checked"].includes(text.trim().toLowerCase()); break;
          case "date": { const d = new Date(text); row[field.name] = text && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, field.date_include_time ? 24 : 10) : null; break; }
          case "single_select": { const o = field.select_options?.find((x) => x.value === text.trim()); row[field.name] = o ? { id: o.id, value: o.value, color: o.color } : null; break; }
          case "multiple_select": row[field.name] = text.split(",").map((t) => field.select_options?.find((x) => x.value === t.trim())).filter(Boolean); break;
          case "link_row": row[field.name] = []; break;
          default: row[field.name] = text || null;
        }
      }
    }
  }

  function primaryValue(tableId: number, rowId: number) {
    const primary = tableFields(tableId).find((f) => f.primary);
    return primary ? tables.find((t) => t.id === tableId)?.rows.get(rowId)?.[primary.name] ?? "" : "";
  }

  /** Request values (option ids, row ids) → stored values, as Baserow does. */
  function write(table: FakeTable, row: Row, values: Record<string, unknown>): Response | null {
    for (const [name, value] of Object.entries(values)) {
      const field = tableFields(table.id).find((f) => f.name === name);
      if (!field) return json({ error: "ERROR_NO_SUCH_FIELD", detail: name }, 400);
      if (field.type === "single_select") {
        const option = value === null ? null : field.select_options?.find((o) => o.id === value || o.value === value);
        if (value !== null && !option) return json({ error: "ERROR_REQUEST_BODY_VALIDATION" }, 400);
        row[name] = option ? { id: option.id, value: option.value, color: option.color } : null;
      } else if (field.type === "multiple_select") {
        row[name] = (value as number[]).map((v) => field.select_options!.find((o) => o.id === v)).filter(Boolean);
      } else if (field.type === "link_row") {
        row[name] = (value as number[]).map((v) => ({ id: v, value: String(primaryValue(field.link_row_table_id!, v)) }));
      } else if (field.type === "boolean") {
        row[name] = Boolean(value);
      } else if (field.type === "number") {
        row[name] = value === null || value === undefined ? null : String(value);
      } else {
        row[name] = value;
      }
    }
    row["Updated At"] = new Date().toISOString();
    return null;
  }

  function blankRow(table: FakeTable): Row {
    const row: Row = { id: id() };
    for (const f of tableFields(table.id)) row[f.name] = f.type === "link_row" || f.type === "multiple_select" ? [] : f.type === "boolean" ? false : null;
    row["Created At"] = row["Updated At"] = new Date().toISOString();
    return row;
  }

  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    const auth = new Headers(init?.headers).get("authorization");
    const url = new URL(input);
    const path = url.pathname;
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    calls.push({ method, path, body });
    if (path === "/api/user/token-auth/") return body.email === login.email && body.password === login.password ? json({ access_token: token }) : json({ error: "ERROR_INVALID_CREDENTIALS" }, 400);
    const databaseCall = path.startsWith("/api/database/rows/") || path.startsWith("/api/database/fields/");
    const tokenOk = auth === `JWT ${token}` || (databaseCall && login.databaseToken !== undefined && auth === `Token ${login.databaseToken}`);
    if (!tokenOk) return json({ error: "ERROR_INVALID_TOKEN" }, 401);
    let m: RegExpExecArray | null;
    if (method === "POST" && (m = /^\/api\/database\/rows\/table\/(\d+)\/batch\/$/.exec(path))) {
      const table = tables.find((t) => t.id === Number(m![1]));
      if (!table) return json({ error: "ERROR_TABLE_DOES_NOT_EXIST" }, 404);
      const items: Row[] = [];
      for (const values of (body.items as Record<string, unknown>[]) ?? []) {
        const row = blankRow(table);
        const refused = write(table, row, values);
        if (refused && !refused.ok) return refused;
        table.rows.set(row.id, row);
        items.push(row);
      }
      return json({ items });
    }
    if (method === "PATCH" && (m = /^\/api\/database\/rows\/table\/(\d+)\/batch\/$/.exec(path))) {
      const table = tables.find((t) => t.id === Number(m![1]));
      if (!table) return json({ error: "ERROR_TABLE_DOES_NOT_EXIST" }, 404);
      const items: Row[] = [];
      for (const { id: rowId, ...values } of (body.items as ({ id: number } & Record<string, unknown>)[]) ?? []) {
        const row = table.rows.get(rowId);
        if (!row) return json({ error: "ERROR_ROW_DOES_NOT_EXIST" }, 404);
        const refused = write(table, row, values);
        if (refused && !refused.ok) return refused;
        items.push(row);
      }
      return json({ items });
    }
    if (method === "POST" && (m = /^\/api\/database\/tables\/database\/(\d+)\/$/.exec(path))) {
      const t: FakeTable = { id: id(), name: String(body.name), databaseId: Number(m[1]), rows: new Map() };
      tables.push(t);
      const primaryName = String(((body.data as string[][] | undefined)?.[0]?.[0]) ?? "Name");
      fields.push({ id: id(), tableId: t.id, name: primaryName, type: "text", primary: true });
      return json({ id: t.id, name: t.name });
    }
    if (method === "POST" && (m = /^\/api\/database\/fields\/table\/(\d+)\/$/.exec(path))) {
      addField(Number(m[1]), body);
      const created = fields[fields.length - 1].tableId === Number(m[1]) ? fields[fields.length - 1] : fields[fields.length - 2];
      for (const t of tables.filter((x) => x.id === Number(m![1]))) for (const row of t.rows.values()) row[created.name] ??= created.type === "link_row" || created.type === "multiple_select" ? [] : created.type === "boolean" ? false : null;
      return json(fieldOut(created));
    }
    if (method === "PATCH" && (m = /^\/api\/database\/fields\/(\d+)\/$/.exec(path))) {
      const field = fields.find((f) => f.id === Number(m![1]));
      if (!field) return json({ error: "ERROR_FIELD_DOES_NOT_EXIST" }, 404);
      changeField(field, body);
      return json(fieldOut(field));
    }
    if (method === "GET" && path === "/api/workspaces/") return json(workspaces);
    if (method === "DELETE" && (m = /^\/api\/workspaces\/(\d+)\/$/.exec(path))) {
      const index = workspaces.findIndex((w) => w.id === Number(m![1]));
      if (index < 0) return json({ error: "ERROR_GROUP_DOES_NOT_EXIST" }, 404);
      workspaces.splice(index, 1);
      return new Response(null, { status: 204 });
    }
    if (method === "GET" && path === "/api/applications/") return json(databases.map(dbOut));
    if (method === "GET" && (m = /^\/api\/applications\/workspace\/(\d+)\/$/.exec(path))) return json(databases.filter((d) => d.workspaceId === Number(m![1])).map(dbOut));
    if (method === "GET" && path === "/api/database/tables/all-tables/") return json(tables.map((t) => ({ id: t.id, name: t.name, database_id: t.databaseId })));
    if (method === "GET" && (m = /^\/api\/database\/fields\/table\/(\d+)\/$/.exec(path))) return json(tableFields(Number(m[1])).map(fieldOut));
    if (method === "POST" && (m = /^\/api\/database\/webhooks\/table\/(\d+)\/$/.exec(path))) {
      const hook = { id: id(), tableId: Number(m[1]), url: String(body.url), headers: body.headers as Record<string, string>, events: body.events as string[] };
      webhooks.set(hook.id, hook);
      return json({ id: hook.id });
    }
    if (method === "DELETE" && (m = /^\/api\/database\/webhooks\/(\d+)\/$/.exec(path))) {
      return webhooks.delete(Number(m[1])) ? new Response(null, { status: 204 }) : json({ error: "ERROR_TABLE_WEBHOOK_DOES_NOT_EXIST" }, 404);
    }
    const rowPath = /^\/api\/database\/rows\/table\/(\d+)\/(?:(\d+)\/)?$/.exec(path);
    if (!rowPath) return json({ error: "not found" }, 404);
    state.inflight++;
    state.maxInflight = Math.max(state.maxInflight, state.inflight);
    try {
      if (state.delayMs) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
      if (state.fail && state.fail.times > 0) {
        state.fail.times--;
        const { status, retryAfter } = state.fail;
        if (!state.fail.times) state.fail = null;
        return new Response(JSON.stringify({ error: "fake failure" }), { status, headers: { "content-type": "application/json", ...(retryAfter ? { "retry-after": String(retryAfter) } : {}) } });
      }
      return await rowRequest(method, url, rowPath, body);
    } finally {
      state.inflight--;
    }
  };

  async function rowRequest(method: string, url: URL, rowPath: RegExpExecArray, body: Record<string, unknown>): Promise<Response> {
    const table = tables.find((t) => t.id === Number(rowPath[1]));
    if (!table) return json({ error: "ERROR_TABLE_DOES_NOT_EXIST" }, 404);
    const rowId = rowPath[2] ? Number(rowPath[2]) : null;
    if (method === "GET" && rowId === null) {
      let rows = [...table.rows.values()];
      const filters = url.searchParams.get("filters");
      if (filters) {
        const spec = JSON.parse(filters) as { filters: { field: string; type: string; value: string }[] };
        rows = rows.filter((r) => spec.filters.every((f) => String(r[f.field] ?? "") === f.value));
      }
      const order = url.searchParams.get("order_by");
      if (order) {
        const desc = order.startsWith("-");
        const key = order.replace(/^-/, "");
        // As Baserow: only fields can be sorted on; the row id is not one.
        if (key === "id") return json({ error: "ERROR_ORDER_BY_FIELD_NOT_FOUND", detail: "The field id was not found in the table." }, 400);
        const value = (r: Row) => String(r[key] ?? "");
        rows.sort((a, b) => (value(a) < value(b) ? -1 : value(a) > value(b) ? 1 : 0) * (desc ? -1 : 1));
      }
      const size = Number(url.searchParams.get("size") ?? 100);
      const page = Number(url.searchParams.get("page") ?? 1);
      const slice = rows.slice((page - 1) * size, page * size);
      return json({ count: rows.length, next: page * size < rows.length ? "more" : null, results: slice });
    }
    if (method === "GET") {
      const row = table.rows.get(rowId!);
      return row ? json(row) : json({ error: "ERROR_ROW_DOES_NOT_EXIST" }, 404);
    }
    // Writes.
    if (state.onWrite) { const hook = state.onWrite; state.onWrite = null; await hook(); }
    const lose = state.lose;
    state.lose = null;
    if (lose === "before") throw new Error("ECONNRESET");
    let result: Response;
    if (method === "POST") {
      const row = blankRow(table);
      result = write(table, row, body) ?? json(row);
      if (result.ok) table.rows.set(row.id, row);
    } else if (method === "PATCH") {
      const row = table.rows.get(rowId!);
      if (!row) return json({ error: "ERROR_ROW_DOES_NOT_EXIST" }, 404);
      result = write(table, row, body) ?? json(row);
    } else if (method === "DELETE") {
      result = table.rows.delete(rowId!) ? new Response(null, { status: 204 }) : json({ error: "ERROR_ROW_DOES_NOT_EXIST" }, 404);
    } else {
      result = json({ error: "method" }, 405);
    }
    if (lose === "after") throw new Error("ETIMEDOUT");
    return result;
  }
  return { workspaces, databases, tables, fields, webhooks, calls, state, fetch, addField, changeField, id, blankRow, write, revokeSessions };
}

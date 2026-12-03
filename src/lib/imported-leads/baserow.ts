import "server-only";

import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { z } from "zod";
import { outreachHistoryField } from "@/lib/initial-outreach/content";
import { trackApiRequest } from "@/lib/api-usage/track";
import { loadProviderConnection } from "@/lib/v2/provider-config";
import { baserowOrigin, listBaserowTables } from "@/lib/v2/provider-checks";
import { crmFields, type Lead, type ViewConfig } from "./config";
import { ImportedLeadError } from "./errors";

const fieldSchema = z.array(z.object({ id: z.number().int(), name: z.string(), type: z.string() }));
const rowSchema = z.looseObject({ id: z.number().int().positive() });
const rowsSchema = z.object({ count: z.number().int().nonnegative(), next: z.string().nullable(), results: z.array(rowSchema) });
export type BaserowRow = z.infer<typeof rowSchema>;
export const crmPageSize = 50;

export function baserowValue(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  if (value && typeof value === "object" && "value" in value && !Array.isArray(value)) return baserowValue(value.value);
  if (Array.isArray(value)) return value.map(baserowValue).filter(Boolean).join(", ");
  return "";
}

export function toLead(row: BaserowRow): Lead {
  return { id: row.id, fields: Object.fromEntries(crmFields.map((name) => [name, baserowValue(row[name])])) };
}

export async function baserowConnection() {
  const connection = await loadProviderConnection("baserow");
  if (!connection?.values.tableId) throw new ImportedLeadError("Select a CRM table in Baserow Settings.", 409);
  const origin = baserowOrigin(connection.values.origin);
  const target = Number(connection.values.tableId);
  const secret = connection.secret;
  const tableRef = createHash("sha256").update(JSON.stringify([origin, target])).digest("hex");

  async function request<T>(path: string, schema: z.ZodType<T>, method = "GET", body?: unknown, deleting = false) {
    let response: Response;
    try {
      response = await trackApiRequest("baserow", method === "GET" ? "crm_read" : "crm_write", () => fetch(`${origin}/api/database/${path}`, {
        method, headers: { Authorization: `Token ${secret}`, "Content-Type": "application/json", Accept: "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: "no-store", signal: AbortSignal.timeout(12_000), redirect: "error",
      }));
    } catch { throw new ImportedLeadError("Baserow did not respond. Check the connection and reload before retrying.", 502); }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 401 || response.status === 403) throw new ImportedLeadError(deleting ? "Grant Delete permission for the CRM table to the Baserow token." : "Check the Baserow token’s read, create, and update permissions.", 403);
      if (response.status === 404) throw new ImportedLeadError("The Baserow table, row, or API endpoint was not found.", 404);
      throw new ImportedLeadError(`Baserow rejected the ${method === "GET" ? "read" : "write"} (HTTP ${response.status}). Check the configured table and field types.`, response.status === 400 ? 400 : 502);
    }
    if (response.status === 204) return schema.parse(undefined);
    const parsed = schema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw new ImportedLeadError("Baserow returned an unexpected response. Reload before retrying.", 502);
    return parsed.data;
  }

  const fields = (table = target) => request(`fields/table/${table}/`, fieldSchema);
  function rows(table: number, options: Record<string, string | number> = {}) {
    const query = new URLSearchParams({ user_field_names: "true" });
    for (const [key, value] of Object.entries(options)) query.set(key, String(value));
    return request(`rows/table/${table}/?${query}`, rowsSchema);
  }
  async function identityRows() {
    const items: Lead[] = [];
    for (let page = 1;; page += 1) {
      const batch = await rows(target, { page, size: 200, include: "Name,Company,Email,LinkedIn URL" });
      items.push(...batch.results.map(toLead));
      if (!batch.next) return items;
    }
  }
  const row = async (id: number) => toLead(await request(`rows/table/${target}/${id}/?user_field_names=true`, rowSchema));
  const update = async (id: number, patch: Lead["fields"] & Partial<Record<typeof outreachHistoryField, string>>) =>
    toLead(await request(`rows/table/${target}/${id}/?user_field_names=true`, rowSchema, "PATCH", patch));
  const updateCampaignHistory = (id: number, history: string) =>
    request(`rows/table/${target}/${id}/?user_field_names=true`, rowSchema, "PATCH", { "Campaign Outreach History": history });
  const updateMeetingHistory = (id: number, history: string) =>
    request(`rows/table/${target}/${id}/?user_field_names=true`, rowSchema, "PATCH", { "Meeting history": history });
  const create = (items: Lead["fields"][]) =>
    request(`rows/table/${target}/batch/?user_field_names=true`, z.object({ items: z.array(rowSchema) }), "POST", { items });
  const deleteRows = (ids: number[]) =>
    request(`rows/table/${target}/batch-delete/`, z.undefined(), "POST", { items: ids }, true);
  return { origin, target, tableRef, fields, rows, row, update, updateCampaignHistory, updateMeetingHistory, create, deleteRows, identityRows, tables: () => listBaserowTables(origin, secret) };
}

export type BaserowConnection = Awaited<ReturnType<typeof baserowConnection>>;

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export async function withCrmWrite<T>(connection: BaserowConnection, write: (tx: Transaction) => Promise<T>) {
  return db.transaction(async (tx) => {
    const [row] = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(hashtextextended(${`crm-import:${connection.origin}:${connection.target}`}, 0)) as locked`);
    if (!row?.locked) throw new ImportedLeadError("Another CRM write is in progress. Try again in a moment.", 409);
    return write(tx);
  });
}

export async function crmTable(connection: BaserowConnection) {
  const fields = await connection.fields();
  const byName = new Map(fields.map((field) => [field.name, field]));
  const missing = crmFields.filter((name) => !byName.has(name));
  const incompatible = fields.filter(({ name, type }) => crmFields.some((field) => field === name) && !["text", "long_text"].includes(type));
  if (missing.length || incompatible.length) {
    throw new ImportedLeadError([
      missing.length ? `Missing fields: ${missing.join(", ")}.` : "",
      incompatible.length ? `These fields need text or long text types: ${incompatible.map(({ name }) => name).join(", ")}.` : "",
    ].filter(Boolean).join(" "), 409);
  }
}

export async function listCrmLeads(view: ViewConfig, page: number, researchQueue = false) {
  const connection = await baserowConnection();
  await crmTable(connection);
  const filter = Object.entries(view.filters).flatMap(([name, value]) =>
    value.trim() ? [{ field: name, type: "contains", value: value.trim() }] : []);
  const groups = researchQueue ? [{ filter_type: "OR", groups: [], filters: [
    { field: "Research Status", type: "empty", value: "" },
    ...["Pending", "Failed", "Partial"].map((value) => ({ field: "Research Status", type: "equal", value })),
  ] }] : [];
  const batch = await connection.rows(connection.target, {
    page, size: crmPageSize, search: view.search, order_by: `${view.descending ? "-" : ""}${view.sort}`,
    ...(filter.length || groups.length ? { filters: JSON.stringify({ filter_type: "AND", filters: filter, groups }) } : {}),
  });
  return { tableRef: connection.tableRef, rows: batch.results.map(toLead), count: batch.count, hasNext: Boolean(batch.next), pageSize: crmPageSize };
}

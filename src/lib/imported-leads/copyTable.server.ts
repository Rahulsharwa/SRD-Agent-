import "server-only";

import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { baserowConnection, crmTable, withCrmWrite } from "./baserow";
import { identityText, linkedinUrl, normalizedEmail } from "./config";
import { currentOrganizationId } from "@/lib/tenancy/scope";

/**
 * Copies an Imported Leads table from one Baserow into the organization's
 * current Imported Leads table (plan Phase 9: local table 844 → Cloud), then
 * points AgentSDR's own records at the new rows. Those records name a lead by
 * `tableRef` (sha256 of [origin, table id]) and row id, so each is remapped:
 *
 *   lead_research.subject_key           baserow:<ref>:<row>
 *   initial_research_approvals.lead_key <ref>:<row>
 *   initial_outreach_emails.lead_key    <ref>:<row>
 *   people.raw.campaignBaserow          { tableRef, rowId }
 *
 * Idempotent: a row already in the target (same email, LinkedIn URL, or name
 * and company) is matched, not created again, and a key that already exists
 * under the new reference is left alone and reported. Without `apply` nothing
 * is written anywhere; only the target's fields and rows are read.
 */

export const tableRefOf = (origin: string, tableId: number) => createHash("sha256").update(JSON.stringify([origin, tableId])).digest("hex");

export type CopyRow = { oldId: number; newId: number | null; action: "create" | "match"; label: string };
export type CopyReport = {
  apply: boolean;
  sourceRef: string; targetRef: string; targetTable: number;
  rows: CopyRow[];
  copiedColumns: string[]; skippedColumns: string[];
  remapped: { research: number; approvals: number; emails: number; people: number };
  conflicts: string[];
};

const BATCH = 100;

function identities(fields: Record<string, string>) {
  return [
    normalizedEmail(fields["Email"]) && `e:${normalizedEmail(fields["Email"])}`,
    linkedinUrl(fields["LinkedIn URL"]) && `l:${linkedinUrl(fields["LinkedIn URL"])}`,
    identityText(fields["Name"]) && identityText(fields["Company"]) && `n:${identityText(fields["Name"])}|${identityText(fields["Company"])}`,
  ].filter(Boolean) as string[];
}

export async function copyImportedLeadsTable(input: {
  rows: Record<string, string>[];
  source: { origin: string; tableId: number };
  apply: boolean;
}): Promise<CopyReport> {
  const connection = await baserowConnection();
  await crmTable(connection);
  const sourceRef = tableRefOf(input.source.origin, input.source.tableId);
  if (sourceRef === connection.tableRef) throw new Error("The source table is the organization's current Imported Leads table; nothing to copy.");

  const fields = await connection.fields();
  const writable = new Set(fields.filter((f) => f.type === "text" || f.type === "long_text").map((f) => f.name));
  const columns = [...new Set(input.rows.flatMap((row) => Object.keys(row)))].filter((name) => name !== "id");
  const copiedColumns = columns.filter((name) => writable.has(name));
  const skippedColumns = columns.filter((name) => !writable.has(name));

  // What the target already holds, by identity.
  const existing = new Map<string, number>();
  for (const lead of await connection.identityRows()) {
    for (const key of identities(lead.fields as Record<string, string>)) if (!existing.has(key)) existing.set(key, lead.id);
  }

  const rows: CopyRow[] = [];
  const toCreate: { row: CopyRow; values: Record<string, string> }[] = [];
  for (const source of input.rows) {
    const oldId = Number(source.id);
    if (!Number.isInteger(oldId) || oldId <= 0) throw new Error("Every source row needs its Baserow row id in an \"id\" column.");
    const keys = identities(source);
    const match = keys.map((key) => existing.get(key)).find((id) => id !== undefined);
    const row: CopyRow = { oldId, newId: match ?? null, action: match ? "match" : "create", label: source["Name"] || source["Email"] || `row ${oldId}` };
    rows.push(row);
    if (!match) {
      toCreate.push({ row, values: Object.fromEntries(copiedColumns.map((name) => [name, source[name] ?? ""]).filter(([, value]) => value !== "")) });
      for (const key of keys) existing.set(key, -oldId); // a later duplicate in the file matches this one
    }
  }
  // A later duplicate of a row being created points at that row once it exists.
  const pending = new Map(toCreate.map(({ row }) => [-row.oldId, row]));

  const report: CopyReport = {
    apply: input.apply, sourceRef, targetRef: connection.tableRef, targetTable: connection.target,
    rows, copiedColumns, skippedColumns, remapped: { research: 0, approvals: 0, emails: 0, people: 0 }, conflicts: [],
  };

  await withCrmWrite(connection, async (tx) => {
    if (input.apply) {
      for (let i = 0; i < toCreate.length; i += BATCH) {
        const batch = toCreate.slice(i, i + BATCH);
        const created = await connection.create(batch.map(({ values }) => values));
        if (created.items.length !== batch.length) throw new Error("Baserow created a different number of rows than were sent; re-run to match them.");
        batch.forEach(({ row }, index) => { row.newId = created.items[index].id; });
      }
      for (const row of rows) if (row.newId !== null && row.newId < 0) row.newId = pending.get(row.newId)?.newId ?? null;
    }

    const org = currentOrganizationId();
    for (const row of rows) {
      const newId = row.newId ?? 0; // dry run: count against a placeholder
      const moves = [
        { name: "research", table: "lead_research", column: "subject_key", from: `baserow:${sourceRef}:${row.oldId}`, to: `baserow:${connection.tableRef}:${newId}` },
        { name: "approvals", table: "initial_research_approvals", column: "lead_key", from: `${sourceRef}:${row.oldId}`, to: `${connection.tableRef}:${newId}` },
        { name: "emails", table: "initial_outreach_emails", column: "lead_key", from: `${sourceRef}:${row.oldId}`, to: `${connection.tableRef}:${newId}` },
      ] as const;
      for (const move of moves) {
        const table = sql.identifier(move.table);
        const column = sql.identifier(move.column);
        const [{ n }] = await tx.execute<{ n: number }>(sql`select count(*)::int as n from ${table} where organization_id = ${org} and ${column} = ${move.from}`);
        if (!n) continue;
        if (row.newId !== null && row.newId > 0) {
          const [{ taken }] = await tx.execute<{ taken: number }>(sql`select count(*)::int as taken from ${table} where organization_id = ${org} and ${column} = ${move.to}`);
          if (taken) { report.conflicts.push(`${move.table}: ${move.to} already exists; ${move.from} left as it was`); continue; }
        }
        if (input.apply && row.newId !== null && row.newId > 0) {
          await tx.execute(sql`update ${table} set ${column} = ${move.to} where organization_id = ${org} and ${column} = ${move.from}`);
        }
        report.remapped[move.name] += n;
      }
      const match = sql`organization_id = ${org} and raw->'campaignBaserow'->>'tableRef' = ${sourceRef} and (raw->'campaignBaserow'->>'rowId')::bigint = ${row.oldId}`;
      const [{ n }] = await tx.execute<{ n: number }>(sql`select count(*)::int as n from people where ${match}`);
      if (n && input.apply && row.newId !== null && row.newId > 0) {
        await tx.execute(sql`update people set raw = jsonb_set(jsonb_set(raw, '{campaignBaserow,tableRef}', to_jsonb(${connection.tableRef}::text)), '{campaignBaserow,rowId}', to_jsonb(${row.newId}::bigint)), updated_at = now() where ${match}`);
      }
      report.remapped.people += n;
    }
  });
  return report;
}

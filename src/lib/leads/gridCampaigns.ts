import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { gridColumns, gridRows, gridTables } from "@/lib/grid/schema";
import { outreachCampaigns, outreachLeads, suppressionList } from "@/lib/outreach/schema";
import { normalizeEmail, normalizeLinkedinSourceIdentifier } from "./identity";
import { importRuns } from "./schema";
import { upsertPerson, withLeadTransaction } from "./records";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";

/** Tables create email campaigns only (LinkedIn was retired). */
export type GridCampaignChannel = "email";

export type GridCampaignMapping = Partial<Record<
  | "email"
  | "linkedinUrl"
  | "firstName"
  | "lastName"
  | "fullName"
  | "title"
  | "companyName"
  | "companyDomain",
  string
>>;

export type CreateGridCampaignInput = {
  tableId: string;
  channel: GridCampaignChannel;
  name: string;
  rowIds: string[];
  mapping: GridCampaignMapping;
};

export type GridCampaignFailure = { rowId: string; error: string };

function stringCell(cells: Record<string, unknown>, key?: string): string | null {
  if (!key) return null;
  const value = cells[key];
  if (value === null || value === undefined) return null;
  const text = typeof value === "string" ? value.trim() : String(value).trim();
  return text || null;
}

/** Produces a token-safe alias while retaining the displayed source name. */
export function templateVariableKey(label: string): string {
  const words = label.trim().split(/[^a-zA-Z0-9]+/).filter(Boolean);
  if (!words.length) return "";
  const key = words
    .map((word, index) => index === 0
      ? word[0]!.toLowerCase() + word.slice(1)
      : word[0]!.toUpperCase() + word.slice(1))
    .join("");
  return /^\d/.test(key) ? `field${key}` : key;
}

export function gridRowToPersonInput(
  cells: Record<string, unknown>,
  columns: { key: string; name: string }[],
  mapping: GridCampaignMapping,
) {
  const mappedKeys = new Set(Object.values(mapping).filter(Boolean));
  const raw: Record<string, unknown> = {};
  for (const column of columns) {
    if (mappedKeys.has(column.key) || !(column.key in cells)) continue;
    const value = cells[column.key];
    raw[column.name] = value;
    const alias = templateVariableKey(column.name);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(column.name) && alias && !(alias in raw)) raw[alias] = value;
  }

  return {
    email: stringCell(cells, mapping.email),
    linkedinUrl: stringCell(cells, mapping.linkedinUrl),
    firstName: stringCell(cells, mapping.firstName),
    lastName: stringCell(cells, mapping.lastName),
    fullName: stringCell(cells, mapping.fullName),
    title: stringCell(cells, mapping.title),
    company: {
      name: stringCell(cells, mapping.companyName),
      domain: stringCell(cells, mapping.companyDomain),
    },
    raw,
  };
}

export async function createCampaignFromGrid(input: CreateGridCampaignInput) {
  if (input.channel !== "email") throw new Error("Tables create email campaigns only");
  const name = input.name.trim();
  if (!name) throw new Error("Campaign name is required");
  if (!input.rowIds.length) throw new Error("Select at least one row");
  if (!input.mapping.email) throw new Error("Map an Email column");

  // grid_columns / grid_rows inherit their scope from the table: prove the
  // table is this organization's before reading either.
  const [ownTable] = await db.select({ id: gridTables.id }).from(gridTables).where(and(inOrg(gridTables), eq(gridTables.id, input.tableId))).limit(1);
  if (!ownTable) throw new Error("Table not found");

  const [columns, rows] = await Promise.all([
    db.select({ key: gridColumns.key, name: gridColumns.name }).from(gridColumns).where(eq(gridColumns.tableId, input.tableId)),
    db.select({ id: gridRows.id, cells: gridRows.cells }).from(gridRows).where(and(eq(gridRows.tableId, input.tableId), inArray(gridRows.id, [...new Set(input.rowIds)]))),
  ]);
  if (rows.length !== new Set(input.rowIds).size) throw new Error("One or more selected rows do not belong to this table");
  const knownKeys = new Set(columns.map((column) => column.key));
  for (const key of Object.values(input.mapping)) {
    if (key && !knownKeys.has(key)) throw new Error("The mapping contains a column that no longer exists");
  }

  const failures: GridCampaignFailure[] = [];
  const prepared = rows.flatMap((row) => {
    const person = gridRowToPersonInput(row.cells ?? {}, columns, input.mapping);
    const email = normalizeEmail(person.email);
    if (!email) {
      failures.push({ rowId: row.id, error: "Missing or invalid email" });
      return [];
    }
    return [{ row, person: { ...person, email, linkedinUrl: normalizeLinkedinSourceIdentifier(person.linkedinUrl) } }];
  });
  if (!prepared.length) throw new Error("None of the selected rows has a valid email");

  return withLeadTransaction(async (tx) => {
    const [campaign] = await tx.insert(outreachCampaigns).values({ organizationId: currentOrganizationId(), name, status: "draft", sequence: [] }).returning({ id: outreachCampaigns.id });
    const campaignId = campaign.id;

    const suppressed = new Set((await tx.select({ email: suppressionList.email }).from(suppressionList).where(and(inOrg(suppressionList), inArray(suppressionList.email, prepared.map((item) => item.person.email))))).map((item) => item.email));
    let created = 0;
    for (const item of prepared) {
      if (suppressed.has(item.person.email)) {
        failures.push({ rowId: item.row.id, error: "Email is suppressed" });
        continue;
      }
      try {
        const person = await upsertPerson(tx, {
          ...item.person,
          company: item.person.company.name || item.person.company.domain ? item.person.company : null,
          source: `grid:${input.tableId}:campaign:email:${campaignId}`,
        });
        const [lead] = await tx.insert(outreachLeads).values({ personId: person.id, campaignId }).onConflictDoNothing().returning({ id: outreachLeads.id });
        if (!lead) failures.push({ rowId: item.row.id, error: "Person is already in this campaign" });
        else created += 1;
      } catch (error) {
        failures.push({ rowId: item.row.id, error: error instanceof Error ? error.message : String(error) });
      }
    }

    await tx.insert(importRuns).values({
      organizationId: currentOrganizationId(),
      source: "grid",
      gridTableId: input.tableId,
      destination: "campaign",
      destinationCampaignId: campaignId,
      mapping: { channel: "email", fields: input.mapping, unmapped: "people.raw" },
      stats: { selected: rows.length, created, failed: failures.length },
    });
    return { campaignId, channel: "email" as const, created, failed: failures.length, failures };
  });
}

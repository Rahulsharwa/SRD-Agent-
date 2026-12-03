import "server-only";

import { createHash } from "node:crypto";
import { z } from "zod";
import { parseSpreadsheet } from "@/lib/grid/import";
import { baserowConnection, baserowValue, crmTable, withCrmWrite, type BaserowConnection } from "./baserow";
import { contactFields, identityKeys, maxImportRows, tableId, validateContact, type ContactField, type Lead } from "./config";
import { ImportedLeadError } from "./errors";

type Source = { headers: string[]; sheets?: string[]; rows: { number: number; cells: string[] }[] };
const columnMapping = z.partialRecord(z.enum(contactFields), z.number().int().nonnegative().max(999));
type Candidate = { number: number; identity: string; values: Lead["fields"]; issues: string[] };
const aliases: Record<ContactField, string[]> = {
  Name: ["name", "full name", "contact name", "person"],
  Company: ["company", "company name", "organization", "organisation", "employer"],
  Email: ["email", "email address", "work email", "business email"],
  "LinkedIn URL": ["linkedin url", "linkedin", "linkedin profile", "linkedin profile url"],
  Industry: ["industry", "sector"], Position: ["position", "title", "job title", "designation"],
  Department: ["department", "team"], Location: ["location", "city", "region", "country"],
  "Company Website": ["company website", "website", "website url", "company url"],
};

function defaultMapping(headers: string[]) {
  const normalized = headers.map((header) => header.toLowerCase().replace(/[_-]+/g, " ").trim());
  return Object.fromEntries(contactFields.flatMap((field) => {
    const index = normalized.findIndex((header) => aliases[field].includes(header));
    return index < 0 ? [] : [[field, index]];
  }));
}

async function sourceFrom(form: FormData, connection: BaserowConnection): Promise<Source> {
  if (form.get("source") === "baserow") {
    const sourceId = tableId.safeParse(form.get("table"));
    if (!sourceId.success || sourceId.data === connection.target) throw new ImportedLeadError("Choose a separate Baserow source table. CRM table rows are already in the CRM.", 400);
    const accessible = await connection.tables();
    if (!accessible.some(({ id }) => id === sourceId.data)) throw new ImportedLeadError("The token cannot access that source table.", 403);
    const headers = (await connection.fields(sourceId.data)).map(({ name }) => name);
    const rows: Source["rows"] = [];
    for (let page = 1;; page += 1) {
      const batch = await connection.rows(sourceId.data, { page, size: 200 });
      if (batch.count > maxImportRows) throw new ImportedLeadError(`The source has more than ${maxImportRows} rows. Import a smaller source table.`, 400);
      rows.push(...batch.results.map((row) => ({ number: row.id, cells: headers.map((name) => baserowValue(row[name])) })));
      if (!batch.next) return { headers, rows };
    }
  }

  const file = form.get("file");
  if (!(file instanceof File) || !/\.(csv|xls|xlsx)$/i.test(file.name) || file.size > 5 * 1024 * 1024) {
    throw new ImportedLeadError("Choose a CSV or Excel file up to 5 MB.", 400);
  }
  const sheetName = form.get("sheet");
  const result = parseSpreadsheet(await file.arrayBuffer(), typeof sheetName === "string" ? sheetName : undefined);
  if (!result.ok) throw new ImportedLeadError(result.error, 400);
  if (typeof sheetName === "string" && !result.sheetNames.includes(sheetName)) throw new ImportedLeadError("The selected Excel sheet was not found.", 400);
  if (result.sheet.totalRows > maxImportRows || result.sheet.headers.length > 250) {
    throw new ImportedLeadError(`Import at most ${maxImportRows} records and 250 columns at a time.`, 400);
  }
  return { headers: result.sheet.headers, sheets: result.sheetNames, rows: result.sheet.rows.map((cells, index) => ({ cells, number: index + 1 })) };
}

function evaluate(source: Source, mapping: z.infer<typeof columnMapping>, current: Lead[]): Candidate[] {
  if (Object.values(mapping).some((index) => index >= source.headers.length)) throw new ImportedLeadError("The source changed. Review the column mapping again.", 409);
  const seen = new Map<string, string>();
  for (const { fields, id } of current) {
    for (const { key } of identityKeys(fields)) if (!seen.has(key)) seen.set(key, `CRM lead #${id}`);
  }
  return source.rows.map(({ cells, number }) => {
    const { values, errors } = validateContact(Object.fromEntries(
      Object.entries(mapping).map(([field, index]) => [field, cells[index] ?? ""]),
    ));
    const keys = identityKeys(values);
    if (!errors.length) {
      for (const { key, label } of keys) {
        const match = seen.get(key);
        if (match) errors.push(`${label} matches ${match}.`);
      }
      if (!errors.length) for (const { key } of keys) seen.set(key, `source record #${number}`);
    }
    return { number, values, identity: values.Email || values["LinkedIn URL"] || values.Name || "Unknown", issues: errors };
  });
}

export async function importLeads(form: FormData) {
  const connection = await baserowConnection();
  await crmTable(connection);
  const source = await sourceFrom(form, connection);
  if (form.get("action") === "columns") return {
    headers: source.headers, sheets: source.sheets ?? [], suggested: defaultMapping(source.headers), total: source.rows.length,
  };

  let rawMapping: unknown;
  let rawHeaders: unknown;
  try {
    rawMapping = JSON.parse(String(form.get("mapping") ?? "null"));
    rawHeaders = JSON.parse(String(form.get("headers") ?? "null"));
  } catch { throw new ImportedLeadError("Invalid column mapping or headers.", 400); }
  const mapping = columnMapping.safeParse(rawMapping);
  if (!mapping.success || !Object.keys(mapping.data).length) throw new ImportedLeadError("Map at least one contact field.", 400);
  const expectedHeaders = z.array(z.string()).safeParse(rawHeaders);
  if (!expectedHeaders.success || expectedHeaders.data.join("\u0000") !== source.headers.join("\u0000")) {
    throw new ImportedLeadError("The source columns changed. Load the source again.", 409);
  }
  const digest = createHash("sha256").update(JSON.stringify({ origin: connection.origin, target: connection.target, source, mapping: mapping.data })).digest("hex");
  const candidates = () => connection.identityRows().then((current) => evaluate(source, mapping.data, current));
  if (form.get("action") === "preview") {
    const records = await candidates();
    return { digest, total: records.length, ready: records.filter(({ issues }) => !issues.length).length, records };
  }
  if (form.get("action") !== "import") throw new ImportedLeadError("Select a supported import action.", 400);
  if (form.get("digest") !== digest) throw new ImportedLeadError("The import source changed. Preview the records again.", 409);
  return withCrmWrite(connection, async () => {
    const records = await candidates();
    const report = records.filter(({ issues }) => issues.length > 0).map(({ number, identity, issues }) => ({ number, identity, issues }));
    const ready = records.filter(({ issues }) => !issues.length);
    let imported = 0;
    for (let index = 0; index < ready.length; index += 50) {
      const batch = ready.slice(index, index + 50);
      const inputs = batch.map(({ values }) => ({ ...values, "Research Status": "Pending", "Email Verification": "Unverified", "Campaign Status": "Not enrolled", "Reply Status": "No reply" }));
      try {
        const response = await connection.create(inputs);
        if (response.items.length !== batch.length) throw new ImportedLeadError("Baserow did not confirm every row. Reload to reconcile before retrying.");
        imported += response.items.length;
      } catch (error) {
        const message = error instanceof ImportedLeadError ? error.message : "Could not confirm this batch in Baserow.";
        report.push(...batch.map(({ number, identity }) => ({ number, identity, issues: [message] })));
      }
    }
    return { total: records.length, imported, report: report.sort((a, b) => a.number - b.number) };
  });
}

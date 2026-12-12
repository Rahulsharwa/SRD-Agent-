import "server-only";

import { createHash } from "node:crypto";
import * as XLSX from "xlsx";
import "@/lib/xlsxCodepages";
import { MAX_IMPORT_BYTES, MAX_IMPORT_ROWS } from "./mapping";

export class ImportFileError extends Error {}

export type ParsedImportFile = { headers: string[]; rows: string[][]; hash: string; size: number };

/**
 * A CSV / XLSX upload → its header row and every non-blank data row as text,
 * exactly as shown in the sheet (numbers formatted, not reinterpreted). The
 * hash is of the bytes, so the same file uploaded twice is recognised.
 */
export function parseImportFile(buffer: ArrayBuffer): ParsedImportFile {
  if (buffer.byteLength === 0) throw new ImportFileError("The file is empty");
  if (buffer.byteLength > MAX_IMPORT_BYTES) throw new ImportFileError(`The file is larger than ${MAX_IMPORT_BYTES / 1024 / 1024} MB`);
  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(buffer, { type: "buffer", dense: true });
  } catch {
    throw new ImportFileError("The file could not be read as CSV or Excel");
  }
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  if (!sheet) throw new ImportFileError("The file has no worksheet");
  const values = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, blankrows: false, raw: false, defval: "" });
  if (!values.length) throw new ImportFileError("The worksheet is empty");
  const width = Math.max(...values.map((row) => row.length));
  const headers = Array.from({ length: width }, (_, i) => String(values[0][i] ?? "").trim() || `Column ${i + 1}`);
  const rows = values.slice(1)
    .map((row) => Array.from({ length: width }, (_, i) => String(row[i] ?? "").trim()))
    .filter((row) => row.some(Boolean));
  if (!rows.length) throw new ImportFileError("The file has a header row but no data rows");
  if (rows.length > MAX_IMPORT_ROWS) throw new ImportFileError(`The file has ${rows.length.toLocaleString("en-US")} rows; the most one import takes is ${MAX_IMPORT_ROWS.toLocaleString("en-US")}`);
  return { headers, rows, hash: createHash("sha256").update(new Uint8Array(buffer)).digest("hex"), size: buffer.byteLength };
}

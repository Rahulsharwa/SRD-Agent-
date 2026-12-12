/**
 * Phase 9 (docs/baserow-cloud/plan.md): copies the old local Baserow table 844
 * "SDR" (16 leads, exported before the local Baserow was removed on
 * 12 Dec 2026) into an organization's current Imported Leads table — Baserow
 * Cloud by default — and remaps AgentSDR's research, approvals, initial
 * outreach emails and campaign references from the old table to the new rows.
 *
 *   bun run --conditions=react-server scripts/copy-local-baserow-table-844.ts --org <organization id>
 *   bun run --conditions=react-server scripts/copy-local-baserow-table-844.ts --org <organization id> --apply
 *
 * Dry run unless --apply: it reads the target table's fields and rows and the
 * local database, and writes nothing. --apply creates the missing rows in the
 * live Baserow table (an outward write) and updates the references in one
 * transaction. Re-running matches rows already copied, so it never duplicates.
 *
 * Options: --file <csv> (default ~/Backups/local-baserow-table-844-SDR-2026-12-12.csv),
 * --source-origin (default http://localhost:8080), --source-table (default 844).
 * Prints counts and row ids only, never lead contents or credentials.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import * as XLSX from "xlsx";

function arg(name: string, fallback?: string) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

async function main() {
  const org = arg("org");
  if (!org || !/^[0-9a-f-]{36}$/i.test(org)) throw new Error("Pass --org <organization id>.");
  const file = arg("file", `${homedir()}/Backups/local-baserow-table-844-SDR-2026-12-12.csv`)!;
  const source = { origin: arg("source-origin", "http://localhost:8080")!, tableId: Number(arg("source-table", "844")) };
  const apply = process.argv.includes("--apply");

  const book = XLSX.read(readFileSync(file), { type: "buffer", raw: true });
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(book.Sheets[book.SheetNames[0]], { defval: "", raw: false })
    .map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, String(value ?? "").trim()])));
  if (!rows.length) throw new Error("The file has no rows.");

  const { runInOrganization } = await import("@/lib/tenancy/scope");
  const { copyImportedLeadsTable } = await import("@/lib/imported-leads/copyTable.server");
  const report = await runInOrganization(org, () => copyImportedLeadsTable({ rows, source, apply }));

  console.log(apply ? "APPLIED" : "DRY RUN (nothing written; pass --apply to copy)");
  console.log(`source ref ${report.sourceRef.slice(0, 12)}… → target table ${report.targetTable} (ref ${report.targetRef.slice(0, 12)}…)`);
  console.log(`rows: ${report.rows.length} — ${report.rows.filter((r) => r.action === "create").length} to create, ${report.rows.filter((r) => r.action === "match").length} already in the target`);
  for (const row of report.rows) console.log(`  row ${row.oldId} → ${row.newId && row.newId > 0 ? row.newId : "(new)"} ${row.action}`);
  console.log(`columns copied: ${report.copiedColumns.length}; not in the target, skipped: ${report.skippedColumns.join(", ") || "none"}`);
  console.log(`references ${apply ? "remapped" : "to remap"}: research ${report.remapped.research}, approvals ${report.remapped.approvals}, initial emails ${report.remapped.emails}, people ${report.remapped.people}`);
  for (const conflict of report.conflicts) console.log(`  conflict: ${conflict}`);
}

main().then(() => process.exit(0)).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

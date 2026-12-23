/** The pure half of a campaign import: which rows enroll, skip or fail (leadImport.ts does the writes). */
import { normalizeEmail } from "@/lib/leads/identity";
import type { ParsedRow } from "./leadImport";

/** `firstRow` is the number reported for rows[0] in `failed`: 2 for a sheet (row 1 is its header), 0 for an API request's list. */
export function planEmailCampaignImport(
  rows: ParsedRow[],
  suppressedEmails: ReadonlySet<string>,
  existingCampaignEmails: ReadonlySet<string>,
  firstRow = 2,
  /** Lower-cased email → why the row cannot join (a V2 campaign of another type; v2/enrollment.server.ts). */
  blockedEmails: ReadonlyMap<string, string> = new Map(),
) {
  let imported = 0;
  let skippedSuppressed = 0;
  let skippedDuplicate = 0;
  const failed: { row: number; email: string; error: string }[] = [];
  const workItems: { row: ParsedRow; enroll: boolean }[] = [];
  const knownCampaignEmails = new Set(existingCampaignEmails);

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNum = i + firstRow;
    if (!normalizeEmail(row.email)) {
      failed.push({ row: rowNum, email: row.email, error: row.email ? "invalid email" : "missing email" });
      continue;
    }
    if (suppressedEmails.has(row.email)) {
      skippedSuppressed += 1;
      continue;
    }
    const blocked = blockedEmails.get(row.email.trim().toLowerCase());
    if (blocked && !knownCampaignEmails.has(row.email)) {
      failed.push({ row: rowNum, email: row.email, error: blocked });
      continue;
    }
    if (knownCampaignEmails.has(row.email)) {
      skippedDuplicate += 1;
      workItems.push({ row, enroll: false });
      continue;
    }
    workItems.push({ row, enroll: true });
    knownCampaignEmails.add(row.email);
    imported += 1;
  }

  return { workItems, imported, skippedSuppressed, skippedDuplicate, failed };
}

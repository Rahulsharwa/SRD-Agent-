import "server-only";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { eq } from "drizzle-orm";
import { organizations } from "@/lib/auth/schema";
import { db } from "@/lib/db";

/**
 * The deletion ledger: one JSON line per completed organization deletion,
 * kept OUTSIDE PostgreSQL (`TENANT_DELETION_LEDGER`, a path on durable
 * storage that is not restored with the database). Restoring a backup taken
 * before a deletion would bring the organization back; the restore procedure
 * replays the ledger first (`scripts/recover-after-restore.ts
 * --deleted-orgs`), so a deleted organization stays deleted.
 *
 * A line holds ids and times only — no names, emails or other personal data.
 */

export type LedgerEntry = { jobId: string; organizationId: string; requestedBy: string; completedAt: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Append a line; returns where it went, or a note when no ledger is configured. */
export async function appendLedger(entry: LedgerEntry, path = process.env.TENANT_DELETION_LEDGER): Promise<string> {
  if (!path) {
    console.warn("[offboarding] TENANT_DELETION_LEDGER is not set; the deletion is not in a ledger outside the database.");
    return "not configured";
  }
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
  return "appended";
}

/** Parse a ledger; malformed lines are reported, not fatal. */
export function parseLedger(text: string): { entries: LedgerEntry[]; invalid: number } {
  const entries: LedgerEntry[] = [];
  const seen = new Set<string>();
  let invalid = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as Partial<LedgerEntry>;
      if (typeof value.organizationId !== "string" || !UUID.test(value.organizationId)) { invalid += 1; continue; }
      if (seen.has(value.organizationId)) continue;
      seen.add(value.organizationId);
      entries.push({ jobId: String(value.jobId ?? ""), organizationId: value.organizationId, requestedBy: String(value.requestedBy ?? ""), completedAt: String(value.completedAt ?? "") });
    } catch {
      invalid += 1;
    }
  }
  return { entries, invalid };
}

/** After a restore: delete again every organization the ledger says is gone but the database still holds. */
export async function reapplyDeletions(text: string, options: { apply: boolean }): Promise<{ listed: number; invalid: number; present: string[]; deleted: number }> {
  const { entries, invalid } = parseLedger(text);
  const present: string[] = [];
  for (const entry of entries) {
    const [row] = await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, entry.organizationId));
    if (row) present.push(row.id);
  }
  let deleted = 0;
  if (options.apply) {
    const { deleteOrganizationRows } = await import("./jobs.server");
    for (const organizationId of present) {
      await deleteOrganizationRows(organizationId);
      deleted += 1;
    }
  }
  return { listed: entries.length, invalid, present, deleted };
}

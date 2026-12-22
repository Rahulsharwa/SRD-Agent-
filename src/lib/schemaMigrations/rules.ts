/**
 * Schema migrations after the fresh-install snapshot (docs/deploy-oci.md,
 * CLAUDE.md "Migrations: expand, then contract"). Pure and dependency-free:
 * scripts/db/migrate.ts imports it inside the Docker image, where only Bun's
 * built-ins are available.
 *
 * A migration is db/migrations/<YYYYMMDDHHMM>-<name>.sql. The unprefixed
 * files there are history (applied by their scripts/add-*.ts before the
 * runner existed, and already in db/schema.sql); the runner ignores them.
 *
 * Expand/contract: a release may only ADD (tables, columns with a default or
 * nullable, indexes, constraints that existing rows satisfy), so the image
 * it replaces keeps working on the new schema and a rollback needs no
 * database change. Dropping, renaming or retyping waits for a later release
 * and must say so with a `-- contract: <why it is safe now>` line.
 */

export const MIGRATION_NAME = /^(\d{12})-[a-z0-9][a-z0-9-]*\.sql$/;

export type MigrationFile = { name: string; sql: string; checksum: string };

/** The runner's migrations, oldest first; history files are skipped. */
export function orderedMigrations(names: string[]): string[] {
  return names.filter((name) => MIGRATION_NAME.test(name)).sort();
}

/** Statements that can break the image still running beside (or before) this release. */
const DESTRUCTIVE: Array<{ pattern: RegExp; what: string }> = [
  { pattern: /\bdrop\s+(table|column|schema|view|materialized\s+view|type|function|trigger)\b/i, what: "drops" },
  { pattern: /\balter\s+table\b[^;]*\bdrop\b/i, what: "drops part of a table" },
  { pattern: /\brename\s+(to|column)\b/i, what: "renames" },
  { pattern: /\balter\s+column\b[^;]*\btype\b/i, what: "changes a column type" },
  { pattern: /\bset\s+not\s+null\b/i, what: "makes a column NOT NULL" },
  { pattern: /\btruncate\b/i, what: "truncates" },
  { pattern: /\bdelete\s+from\b/i, what: "deletes rows" },
];

/** Strips comments and string literals so a word in either never counts as a statement. */
function code(sql: string): string {
  return sql.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/'(?:[^']|'')*'/g, "''");
}

/** Why this migration is not expand-only, or null when it is (or is marked as a deliberate contract step). */
export function contractViolation(sql: string): string | null {
  if (/^\s*--\s*contract:\s*\S/m.test(sql)) return null;
  const body = code(sql);
  const hit = DESTRUCTIVE.find((rule) => rule.pattern.test(body));
  return hit ? `it ${hit.what}; a release may only add (mark a deliberate later step with "-- contract: <why>")` : null;
}

/** CREATE INDEX CONCURRENTLY cannot run in a transaction; such a file says so. */
export function runsInTransaction(sql: string): boolean {
  return !/^\s*--\s*migrate:no-transaction\b/m.test(sql);
}

/** Migrations this build ships that the database has not recorded. */
export function pendingMigrations(shipped: string[], applied: string[]): string[] {
  const done = new Set(applied);
  return orderedMigrations(shipped).filter((name) => !done.has(name));
}

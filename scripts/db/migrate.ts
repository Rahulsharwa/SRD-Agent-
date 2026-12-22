/**
 * Applies the schema migrations in db/migrations/ that this database has not
 * recorded (rules: src/lib/schemaMigrations/rules.ts; docs/deploy-oci.md).
 *
 *   bun scripts/db/migrate.ts            apply pending migrations
 *   bun scripts/db/migrate.ts --status   list applied and pending, change nothing
 *   bun scripts/db/migrate.ts --lint     check every migration is expand-only (no database)
 *
 * Runs before the app in the Docker entrypoint (after setup --if-empty) and
 * on a fresh install after db/schema.sql. Each file is applied in its own
 * transaction (unless it says `-- migrate:no-transaction`) and recorded in
 * schema_migrations with its checksum, under an advisory lock, so two
 * instances starting at once never apply one twice. A recorded migration
 * whose file changed afterwards stops the run: migrations are append-only.
 *
 * Bun's built-in PostgreSQL client and no packages, like setup.ts, so it also
 * runs inside the image.
 */
import { SQL } from "bun";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { contractViolation, orderedMigrations, pendingMigrations, runsInTransaction } from "../../src/lib/schemaMigrations/rules";

const DIR = join(import.meta.dir, "..", "..", "db", "migrations");
/** pg_advisory_lock key: "agentsdr-migrate" — one runner at a time per database. */
const LOCK_KEY = 726_563_901;

async function load() {
  const names = orderedMigrations(await readdir(DIR));
  return Promise.all(names.map(async (name) => {
    const sql = await readFile(join(DIR, name), "utf8");
    return { name, sql, checksum: createHash("sha256").update(sql).digest("hex") };
  }));
}

function lint(files: Awaited<ReturnType<typeof load>>): string[] {
  return files.flatMap((file) => {
    const problem = contractViolation(file.sql);
    return problem ? [`${file.name}: ${problem}`] : [];
  });
}

async function main() {
  const files = await load();
  const problems = lint(files);
  if (process.argv.includes("--lint")) {
    if (problems.length) throw new Error(`Not expand-only:\n  ${problems.join("\n  ")}`);
    console.log(`${files.length} migration(s); all expand-only.`);
    return;
  }
  if (problems.length) throw new Error(`Refusing to migrate; not expand-only:\n  ${problems.join("\n  ")}`);

  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const sql = new SQL(url, { max: 1, tls: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false } });
  try {
    await sql`select pg_advisory_lock(${LOCK_KEY})`;
    await sql`create table if not exists public.schema_migrations (
      name text primary key, checksum text not null, applied_at timestamptz not null default now())`;
    const applied: { name: string; checksum: string }[] = await sql`select name, checksum from public.schema_migrations`;
    const recorded = new Map(applied.map((row) => [row.name, row.checksum]));
    const changed = files.filter((file) => recorded.has(file.name) && recorded.get(file.name) !== file.checksum);
    if (changed.length) throw new Error(`Applied migration(s) were edited afterwards: ${changed.map((f) => f.name).join(", ")}. Add a new migration instead.`);

    const pending = pendingMigrations(files.map((f) => f.name), [...recorded.keys()]);
    if (process.argv.includes("--status")) {
      console.log(`applied: ${applied.length}; pending: ${pending.length ? pending.join(", ") : "none"}`);
      return;
    }
    for (const name of pending) {
      const file = files.find((f) => f.name === name)!;
      const t0 = Date.now();
      if (runsInTransaction(file.sql)) {
        await sql.begin(async (tx) => {
          await tx.unsafe(file.sql);
          await tx`insert into public.schema_migrations (name, checksum) values (${name}, ${file.checksum})`;
        });
      } else {
        await sql.unsafe(file.sql);
        await sql`insert into public.schema_migrations (name, checksum) values (${name}, ${file.checksum})`;
      }
      console.log(`migrated ${name} in ${Date.now() - t0} ms`);
    }
    if (!pending.length) console.log("Schema up to date.");
  } finally {
    await sql`select pg_advisory_unlock(${LOCK_KEY})`.catch(() => {});
    await sql.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message.replace(/postgres(ql)?:\/\/\S+/g, "<url>") : error);
  process.exit(1);
});

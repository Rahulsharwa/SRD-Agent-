/**
 * Read-only: every foreign key in the public schema, checked against its rows.
 * A validated constraint can still be violated when rows were written with FK
 * enforcement off (`session_replication_role = replica`, as some e2e cleanups
 * do on disposable databases); such a database dumps fine but its backup will
 * not restore (pg_restore fails adding the constraint). Run it when a restore
 * drill fails that way, or before relying on a backup.
 *
 *   bun run --conditions=react-server scripts/check-foreign-keys.ts
 *
 * Prints constraint and count only; exits 1 when anything is violated.
 */
import { sql } from "drizzle-orm";

async function main() {
  const { db, sqlClient } = await import("@/lib/db");
  const fks = await db.execute<{ name: string; child: string; parent: string; cols: string[]; pcols: string[] }>(sql`
    select c.conname as name, c.conrelid::regclass::text as child, c.confrelid::regclass::text as parent,
      (select array_agg(attname order by k.i) from unnest(c.conkey) with ordinality k(n, i) join pg_attribute on attrelid = c.conrelid and attnum = k.n) as cols,
      (select array_agg(attname order by k.i) from unnest(c.confkey) with ordinality k(n, i) join pg_attribute on attrelid = c.confrelid and attnum = k.n) as pcols
    from pg_constraint c where c.contype = 'f' and c.connamespace = 'public'::regnamespace order by 2, 1`);
  const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
  let total = 0;
  for (const fk of fks) {
    const cols = fk.cols.map(ident);
    const pcols = fk.pcols.map(ident);
    const [row] = await sqlClient().unsafe(`select count(*)::int as n from ${fk.child} c
      where ${cols.map((col) => `c.${col} is not null`).join(" and ")}
        and not exists (select 1 from ${fk.parent} p where ${cols.map((col, i) => `p.${pcols[i]} = c.${col}`).join(" and ")})`);
    const n = Number((row as unknown as { n: number }).n);
    if (n) console.log(`${fk.child}.${fk.name} (${fk.cols.join(", ")}) → ${fk.parent}: ${n} row(s) with no parent`);
    total += n;
  }
  console.log(total ? `\n${total} violating row(s) across ${fks.length} foreign keys.` : `All ${fks.length} foreign keys hold.`);
  process.exit(total ? 1 : 0);
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });

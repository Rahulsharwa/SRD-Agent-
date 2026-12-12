import "server-only";
import { sql } from "drizzle-orm";
import { db, sqlClient } from "@/lib/db";
import { SCOPED_TABLES } from "@/lib/tenancy/registry";

/**
 * Deleting an organization's PostgreSQL rows, children first (docs/baserow-cloud/plan.md
 * §3.9 step 9). The plan is read from the database's own catalog, not from a
 * hand-kept list:
 *
 *  - Roots: the `organizations` row; every table the tenancy registry scopes
 *    by an organization column; every table whose column points at
 *    organizations; and the users left in no organization (`users` rows).
 *  - Closure: a table with a foreign key into a table being emptied is emptied
 *    of the rows that point there — except SET NULL / SET DEFAULT keys, which
 *    the database clears itself. A table nobody registered (a legacy table, a
 *    log) is found by its foreign key instead of blocking the delete.
 *  - Order: children before parents. Cycles (two tables pointing at each
 *    other) are broken first by nulling a nullable column ("detach"); a cycle
 *    of NOT NULL keys is deleted in one statement (a data-modifying CTE).
 *  - Integrity guards (append-only logs, published sequence versions, Baserow
 *    enqueue triggers) are user triggers: they are disabled for the one
 *    statement that deletes their table, inside its transaction, and enabled
 *    again before it commits; nobody else ever sees them off. The database's
 *    own foreign-key checks stay on throughout.
 *
 * Single tables are deleted in batches of 5,000, each its own transaction, so
 * a crash resumes where it stopped (every predicate only ever matches what is
 * still there). The organization id and user ids are bound parameters ($1, $2).
 */

type ForeignKey = { child: string; childColumn: string; parent: string; parentColumn: string; onDelete: string; nullable: boolean };
export type PlanAction =
  | { kind: "detach"; table: string; column: string; predicate: string }
  | { kind: "delete"; tables: string[]; predicates: Record<string, string> };
export type DeletionPlan = {
  actions: PlanAction[];
  /** Tables with a direct organization (or user) predicate, for verification. */
  direct: Record<string, string>;
  /** Every table emptied, with its full predicate. */
  predicates: Record<string, string>;
  /** Tables with user triggers that are disabled while they are deleted. */
  guarded: string[];
};

const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;
const BATCH = 5000;

/**
 * Every foreign key in the schema. A composite key (most are
 * `(organization_id, x) → (organization_id, id)`) is represented by its
 * identifying pair — the first column that is not organization_id — which is
 * what orders the deletes and reaches the child rows; setting that one column
 * to null releases it (MATCH SIMPLE), so it detaches like a single column.
 */
async function foreignKeys(): Promise<ForeignKey[]> {
  const rows = await db.execute<{ name: string; child: string; child_column: string; parent: string; parent_column: string; on_delete: string; not_null: boolean; position: number }>(sql`
    select c.conname as name, cc.relname as child, ca.attname as child_column, pc.relname as parent, pa.attname as parent_column,
      c.confdeltype as on_delete, ca.attnotnull as not_null, k.position::int as position
    from pg_constraint c
    join pg_class cc on cc.oid = c.conrelid
    join pg_class pc on pc.oid = c.confrelid
    cross join lateral unnest(c.conkey, c.confkey) with ordinality as k(child_attnum, parent_attnum, position)
    join pg_attribute ca on ca.attrelid = c.conrelid and ca.attnum = k.child_attnum
    join pg_attribute pa on pa.attrelid = c.confrelid and pa.attnum = k.parent_attnum
    where c.contype = 'f' and c.connamespace = 'public'::regnamespace
    order by c.conrelid, c.conname, k.position`);
  type Column = (typeof rows)[number];
  const byConstraint = new Map<string, Column[]>();
  for (const row of rows) {
    const key = `${row.child}.${row.name}`;
    byConstraint.set(key, [...(byConstraint.get(key) ?? []), row]);
  }
  return [...byConstraint.values()].map((columns) => {
    const r = columns.length === 1 ? columns[0] : columns.find((c) => c.child_column !== "organization_id") ?? columns[0];
    return { child: r.child, childColumn: r.child_column, parent: r.parent, parentColumn: r.parent_column, onDelete: r.on_delete, nullable: !r.not_null };
  });
}

async function tableColumns(): Promise<Map<string, Set<string>>> {
  const rows = await db.execute<{ table: string; column: string }>(sql`
    select table_name as "table", column_name as "column" from information_schema.columns where table_schema = 'public'`);
  const out = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!out.has(row.table)) out.set(row.table, new Set());
    out.get(row.table)!.add(row.column);
  }
  return out;
}

async function tablesWithUserTriggers(): Promise<Set<string>> {
  const rows = await db.execute<{ table: string }>(sql`
    select distinct c.relname as "table" from pg_trigger t join pg_class c on c.oid = t.tgrelid
    where not t.tgisinternal and c.relnamespace = 'public'::regnamespace`);
  return new Set(rows.map((r) => r.table));
}

/** Strongly connected components (Tarjan), each sorted; singletons included. */
function components(nodes: string[], edges: { from: string; to: string }[]): string[][] {
  const out = new Map<string, string[]>();
  for (const e of edges) out.set(e.from, [...(out.get(e.from) ?? []), e.to]);
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const on = new Set<string>();
  const result: string[][] = [];
  const visit = (v: string) => {
    idx.set(v, index); low.set(v, index); index++;
    stack.push(v); on.add(v);
    for (const w of out.get(v) ?? []) {
      if (!idx.has(w)) { visit(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)); }
      else if (on.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!));
    }
    if (low.get(v) === idx.get(v)) {
      const scc: string[] = [];
      let w: string;
      do { w = stack.pop()!; on.delete(w); scc.push(w); } while (w !== v);
      result.push(scc.sort());
    }
  };
  for (const v of [...nodes].sort()) if (!idx.has(v)) visit(v);
  return result;
}

export async function deletionPlan(): Promise<DeletionPlan> {
  const keys = (await foreignKeys()).filter((k) => k.onDelete !== "n" && k.onDelete !== "d");
  const columns = await tableColumns();
  const roots = new Map<string, string[]>();
  const addRoot = (table: string, predicate: string) => {
    if (!columns.has(table)) return;
    const list = roots.get(table) ?? [];
    if (!list.includes(predicate)) roots.set(table, [...list, predicate]);
  };
  addRoot("organizations", `${ident("id")} = $1::uuid`);
  addRoot("users", `${ident("id")}::text = any($2::text[])`);
  for (const scoped of SCOPED_TABLES) {
    if (columns.get(scoped.table)?.has(scoped.column)) addRoot(scoped.table, `${ident(scoped.column)} = $1::uuid`);
  }
  for (const k of keys) if (k.parent === "organizations" && k.parentColumn === "id") addRoot(k.child, `${ident(k.childColumn)} = $1::uuid`);

  const inSet = new Set(roots.keys());
  for (let grew = true; grew;) {
    grew = false;
    for (const k of keys) if (inSet.has(k.parent) && !inSet.has(k.child)) { inSet.add(k.child); grew = true; }
  }
  const inner = keys.filter((k) => inSet.has(k.child) && inSet.has(k.parent) && k.child !== k.parent);

  // Predicates: a root row, or a row pointing at a row that goes. A path back into a cycle is skipped (the direct predicates cover it; verification checks).
  const memo = new Map<string, string>();
  const building = new Set<string>();
  const predicateOf = (table: string): string => {
    if (memo.has(table)) return memo.get(table)!;
    if (building.has(table)) return "false";
    building.add(table);
    const parts = [...(roots.get(table) ?? [])];
    for (const k of inner) {
      if (k.child !== table) continue;
      const parent = predicateOf(k.parent);
      if (parent !== "false") parts.push(`${ident(k.childColumn)} in (select ${ident(k.parentColumn)} from ${ident(k.parent)} where ${parent})`);
    }
    building.delete(table);
    const predicate = parts.length ? parts.map((p) => `(${p})`).join(" or ") : "false";
    memo.set(table, predicate);
    return predicate;
  };
  for (const table of inSet) predicateOf(table);

  // Break cycles on nullable keys; what stays cyclic is deleted together.
  const nodes = [...inSet];
  const actions: PlanAction[] = [];
  const firstPass = components(nodes, inner.map((k) => ({ from: k.child, to: k.parent })));
  const cyclic = new Set(firstPass.filter((c) => c.length > 1).flat());
  const detached = inner.filter((k) => k.nullable && cyclic.has(k.child) && cyclic.has(k.parent)
    && firstPass.some((c) => c.includes(k.child) && c.includes(k.parent)));
  for (const k of detached) actions.push({ kind: "detach", table: k.child, column: k.childColumn, predicate: predicateOf(k.child) });
  const kept = inner.filter((k) => !detached.includes(k));
  const groups = components(nodes, kept.map((k) => ({ from: k.child, to: k.parent })));

  // Children first over the groups: a group goes once every group pointing into it has gone.
  const groupOf = new Map<string, number>();
  groups.forEach((g, i) => g.forEach((t) => groupOf.set(t, i)));
  const waiting = groups.map(() => new Set<number>());
  for (const k of kept) {
    const child = groupOf.get(k.child)!;
    const parent = groupOf.get(k.parent)!;
    if (child !== parent) waiting[parent].add(child);
  }
  const done = new Set<number>();
  for (let progress = true; progress;) {
    progress = false;
    for (let i = 0; i < groups.length; i++) {
      if (done.has(i) || ![...waiting[i]].every((c) => done.has(c))) continue;
      actions.push({ kind: "delete", tables: groups[i], predicates: Object.fromEntries(groups[i].map((t) => [t, memo.get(t)!])) });
      done.add(i);
      progress = true;
    }
  }
  if (done.size !== groups.length) throw new Error("The deletion order could not be worked out (a cycle remained); nothing was deleted.");

  const guardedAll = await tablesWithUserTriggers();
  return {
    actions,
    direct: Object.fromEntries([...roots].map(([t, list]) => [t, list.map((p) => `(${p})`).join(" or ")])),
    predicates: Object.fromEntries(memo),
    guarded: nodes.filter((t) => guardedAll.has(t)).sort(),
  };
}

/** Users who belong to this organization and to no other: they go with it. */
export async function orphanedUsers(organizationId: string): Promise<string[]> {
  const rows = await db.execute<{ id: string }>(sql`
    select m.user_id::text as id from members m where m.organization_id = ${organizationId}
      and not exists (select 1 from members o where o.user_id = m.user_id and o.organization_id <> ${organizationId})`);
  return rows.map((r) => String(r.id));
}

type Params = [string, string[]];
/**
 * Every statement names both parameters with their types: a predicate may use
 * only one, and Postgres refuses a parameter it cannot type.
 */
const TYPED = "($1::uuid is not null and $2::text[] is not null)";

/** Rows a table still holds for the organization, by a predicate of the plan. */
export async function countWhere(table: string, predicate: string, params: Params): Promise<number> {
  const rows = await sqlClient().unsafe(`select count(*)::int as n from ${ident(table)} where (${predicate}) and ${TYPED}`, params);
  return Number((rows[0] as unknown as { n: number }).n);
}

/** Run one plan action. Returns rows changed per table. */
export async function runAction(action: PlanAction, plan: DeletionPlan, params: Params): Promise<Record<string, number>> {
  const guarded = new Set(plan.guarded);
  const changed: Record<string, number> = {};
  const inTransaction = async (tables: string[], body: (tx: ReturnType<typeof sqlClient>) => Promise<void>) => {
    await sqlClient().begin(async (tx) => {
      await tx.unsafe("SET LOCAL lock_timeout = '10s'");
      for (const t of tables) if (guarded.has(t)) await tx.unsafe(`ALTER TABLE ${ident(t)} DISABLE TRIGGER USER`);
      await body(tx as unknown as ReturnType<typeof sqlClient>);
      for (const t of tables) if (guarded.has(t)) await tx.unsafe(`ALTER TABLE ${ident(t)} ENABLE TRIGGER USER`);
    });
  };
  if (action.kind === "detach") {
    await inTransaction([action.table], async (tx) => {
      const result = await tx.unsafe(`update ${ident(action.table)} set ${ident(action.column)} = null where ${ident(action.column)} is not null and (${action.predicate}) and ${TYPED}`, params);
      changed[action.table] = (result as unknown as { count: number }).count ?? 0;
    });
    return changed;
  }
  if (action.tables.length === 1) {
    const [table] = action.tables;
    changed[table] = 0;
    for (;;) {
      let n = 0;
      await inTransaction([table], async (tx) => {
        const result = await tx.unsafe(`delete from ${ident(table)} where ctid in (select ctid from ${ident(table)} where (${action.predicates[table]}) and ${TYPED} limit ${BATCH})`, params);
        n = (result as unknown as { count: number }).count ?? 0;
      });
      changed[table] += n;
      if (n < BATCH) return changed;
    }
  }
  // A cycle of NOT NULL keys: one statement deletes every table of it.
  await inTransaction(action.tables, async (tx) => {
    const [last, ...rest] = [...action.tables].reverse();
    const ctes = rest.map((t, i) => `d${i} as (delete from ${ident(t)} where (${action.predicates[t]}) and ${TYPED} returning 1)`);
    const counts = rest.map((_, i) => `(select count(*) from d${i})::int as c${i}`);
    const rows = await tx.unsafe(`with ${ctes.join(", ")}, dl as (delete from ${ident(last)} where (${action.predicates[last]}) and ${TYPED} returning 1)
      select ${[...counts, "(select count(*) from dl)::int as cl"].join(", ")}`, params);
    const row = rows[0] as unknown as Record<string, number>;
    rest.forEach((t, i) => { changed[t] = Number(row[`c${i}`]); });
    changed[last] = Number(row.cl);
  });
  return changed;
}

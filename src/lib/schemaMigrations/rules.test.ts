import { describe, expect, test } from "bun:test";
import { contractViolation, orderedMigrations, pendingMigrations, runsInTransaction } from "./rules";

describe("schema migrations", () => {
  test("only timestamped files are migrations, oldest first; history files are skipped", () => {
    expect(orderedMigrations(["v2-agent-output.sql", "202612230900-b.sql", "202612221200-a.sql", "202612221200-A.sql", "notes.md"]))
      .toEqual(["202612221200-a.sql", "202612230900-b.sql"]);
  });

  test("adding is allowed", () => {
    expect(contractViolation(`ALTER TABLE public.outreach_emails ADD COLUMN IF NOT EXISTS note text;
      CREATE TABLE IF NOT EXISTS public.x (id uuid primary key);
      CREATE INDEX CONCURRENTLY IF NOT EXISTS x_idx ON public.x (id);`)).toBeNull();
  });

  test.each([
    ["ALTER TABLE public.x DROP COLUMN note;", "drops"],
    ["DROP TABLE public.x;", "drops"],
    ["ALTER TABLE public.x RENAME COLUMN a TO b;", "renames"],
    ["ALTER TABLE public.x ALTER COLUMN a TYPE bigint;", "changes a column type"],
    ["ALTER TABLE public.x ALTER COLUMN a SET NOT NULL;", "NOT NULL"],
    ["DELETE FROM public.x WHERE true;", "deletes rows"],
  ])("refuses %s", (sql, what) => {
    expect(contractViolation(sql)).toContain(what);
  });

  test("a word in a comment or string is not a statement", () => {
    expect(contractViolation(`-- we will drop table x later\nCOMMENT ON TABLE public.x IS 'never drop table';\nALTER TABLE public.x ADD COLUMN IF NOT EXISTS y int;`)).toBeNull();
  });

  test("a deliberate contract step says why", () => {
    expect(contractViolation(`-- contract: no released image reads x.note since 0.6.0\nALTER TABLE public.x DROP COLUMN note;`)).toBeNull();
  });

  test("concurrent index builds opt out of the transaction", () => {
    expect(runsInTransaction("CREATE INDEX x ON y (z);")).toBe(true);
    expect(runsInTransaction("-- migrate:no-transaction\nCREATE INDEX CONCURRENTLY x ON y (z);")).toBe(false);
  });

  test("pending is what this build ships and the database lacks", () => {
    expect(pendingMigrations(["202612221200-a.sql", "202612230900-b.sql", "history.sql"], ["202612221200-a.sql"])).toEqual(["202612230900-b.sql"]);
    // An older image on a newer schema has nothing pending: the rollback case.
    expect(pendingMigrations(["202612221200-a.sql"], ["202612221200-a.sql", "202612230900-b.sql"])).toEqual([]);
  });
});

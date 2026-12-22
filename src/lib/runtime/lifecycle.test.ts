import { describe, expect, test } from "bun:test";
import { readiness } from "./lifecycle";

describe("readiness", () => {
  const healthy = { database: { ok: true as const, ms: 3 }, pendingMigrations: [] as string[], workersStarted: true, shuttingDown: false };

  test("ready when the database answers, the loops started and no shutdown is under way", () => {
    expect(readiness(healthy).ready).toBe(true);
  });

  test("not ready while the database is down, and says so", () => {
    const result = readiness({ ...healthy, database: { ok: false, reason: "timeout" } });
    expect(result.ready).toBe(false);
    expect(result.checks.database).toEqual({ ok: false, detail: "timeout" });
  });

  test("not ready until every migration this build ships is applied", () => {
    const result = readiness({ ...healthy, pendingMigrations: ["202612230900-add-x.sql"] });
    expect(result.ready).toBe(false);
    expect(result.checks.schema.detail).toContain("202612230900-add-x.sql");
    expect(readiness({ ...healthy, pendingMigrations: null }).ready).toBe(false);
  });

  test("not ready before the loops have started", () => {
    expect(readiness({ ...healthy, workersStarted: false }).ready).toBe(false);
  });

  test("not ready once shutting down, so the load balancer drains the instance", () => {
    const result = readiness({ ...healthy, shuttingDown: true });
    expect(result.ready).toBe(false);
    expect(result.checks.shutdown.ok).toBe(false);
  });
});

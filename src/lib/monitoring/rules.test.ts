import { describe, expect, test } from "bun:test";
import * as rules from "./rules";

describe("monitoring rules", () => {
  test("a send open past five minutes is critical", () => {
    expect(rules.stuckSend(null).status).toBe("ok");
    expect(rules.stuckSend(5).status).toBe("ok");
    expect(rules.stuckSend(6).status).toBe("critical");
  });

  test("stale uncertain emails outrank ones waiting for review", () => {
    expect(rules.uncertainEmails(0, 0).status).toBe("ok");
    expect(rules.uncertainEmails(0, 2)).toMatchObject({ status: "warning", value: 2 });
    expect(rules.uncertainEmails(1, 2)).toMatchObject({ status: "critical", value: 1, message: "1 email uncertain for over 30 minutes." });
  });

  test("any duplicate send is critical; dead letters warn", () => {
    expect(rules.duplicateSend(0).status).toBe("ok");
    expect(rules.duplicateSend(1).status).toBe("critical");
    expect(rules.deadLetters(0, 0).status).toBe("ok");
    expect(rules.deadLetters(2, 1)).toMatchObject({ status: "warning", value: 3 });
  });

  test("heartbeat names the loops that stopped", () => {
    expect(rules.heartbeat([]).status).toBe("unknown");
    expect(rules.heartbeat([{ worker: "a", minutes: 1 }]).status).toBe("ok");
    const result = rules.heartbeat([{ worker: "a", minutes: 1 }, { worker: "b", minutes: 7 }]);
    expect(result.status).toBe("critical");
    expect(result.message).toContain("b (7 min)");
    expect(result.message).not.toContain("a (");
  });

  test("freshness follows the email pause", () => {
    expect(rules.freshness("not_applicable", null).status).toBe("ok");
    expect(rules.freshness("fresh", 3).status).toBe("ok");
    expect(rules.freshness("warning", 6).status).toBe("warning");
    expect(rules.freshness("paused", 20).status).toBe("critical");
    expect(rules.freshness("paused", null).message).toContain("not been read yet");
  });

  test("backlog warns on size, age or a paused Baserow", () => {
    expect(rules.backlog(10, 1, 0).status).toBe("ok");
    expect(rules.backlog(10_001, 1, 0).status).toBe("warning");
    expect(rules.backlog(5, 25, 0).status).toBe("warning");
    expect(rules.backlog(5, 1, 1).message).toContain("paused");
  });

  test("percent used warns past the threshold and needs a limit", () => {
    expect(rules.percentUsed("Connections", 80, 100, 80).status).toBe("ok");
    expect(rules.percentUsed("Connections", 81, 100, 80)).toMatchObject({ status: "warning", value: 81 });
    expect(rules.percentUsed("Storage", 10, null, 80).status).toBe("unknown");
  });

  test("WAL archive: off is unknown, a newer failure is critical", () => {
    const t1 = new Date("2026-12-01T00:00:00Z");
    const t2 = new Date("2026-12-01T01:00:00Z");
    expect(rules.walArchive({ mode: "off", lastArchivedAt: null, lastFailedAt: null, failedCount: 0 }).status).toBe("unknown");
    expect(rules.walArchive({ mode: "on", lastArchivedAt: t2, lastFailedAt: t1, failedCount: 1 }).status).toBe("ok");
    expect(rules.walArchive({ mode: "on", lastArchivedAt: t1, lastFailedAt: t2, failedCount: 1 }).status).toBe("critical");
    expect(rules.walArchive({ mode: "on", lastArchivedAt: null, lastFailedAt: t1, failedCount: 1 }).status).toBe("critical");
  });

  test("failed credentials are listed by name only", () => {
    expect(rules.credentials([]).status).toBe("ok");
    expect(rules.credentials(["Baserow: Main"])).toMatchObject({ status: "critical", message: "Sign-in failing: Baserow: Main." });
  });
});

describe("Baserow row limit", () => {
  test("ok below 90%, warning from 90%, critical at the limit; the fullest workspace decides", () => {
    expect(rules.rowLimit([]).status).toBe("ok");
    expect(rules.rowLimit([{ name: "Leads & CRM", used: 800, limit: 1000 }]).status).toBe("ok");
    expect(rules.rowLimit([{ name: "Leads & CRM", used: 100, limit: 1000 }, { name: "Campaigns", used: 905, limit: 1000 }])).toMatchObject({ status: "warning", value: 90.5 });
    expect(rules.rowLimit([{ name: "Campaigns", used: 1000, limit: 1000 }]).status).toBe("critical");
  });
});

describe("database backups", () => {
  const now = new Date("2026-12-22T12:00:00Z");
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);

  test("nothing recorded is unknown; attempts with no success are critical", () => {
    expect(rules.backup(null, null, now).status).toBe("unknown");
    expect(rules.backup(null, { ok: false, finishedAt: hoursAgo(1) }, now).status).toBe("critical");
  });

  test("age: ok to 26 h, warning to 50 h, critical after", () => {
    const at = (h: number) => rules.backup({ ok: true, finishedAt: hoursAgo(h) }, { ok: true, finishedAt: hoursAgo(h) }, now);
    expect(at(10)).toMatchObject({ status: "ok", value: 10 });
    expect(at(27).status).toBe("warning");
    expect(at(51).status).toBe("critical");
  });

  test("a failure after the newest good backup is critical; an older failure is not", () => {
    expect(rules.backup({ ok: true, finishedAt: hoursAgo(20) }, { ok: false, finishedAt: hoursAgo(2) }, now).status).toBe("critical");
    expect(rules.backup({ ok: true, finishedAt: hoursAgo(2) }, { ok: true, finishedAt: hoursAgo(2) }, now).status).toBe("ok");
  });

  test("restore drill: must have passed, within 8 days", () => {
    expect(rules.restoreDrill(null, now).status).toBe("unknown");
    expect(rules.restoreDrill({ ok: true, finishedAt: hoursAgo(24) }, now)).toMatchObject({ status: "ok", value: 1 });
    expect(rules.restoreDrill({ ok: true, finishedAt: hoursAgo(24 * 9) }, now).status).toBe("warning");
    expect(rules.restoreDrill({ ok: false, finishedAt: hoursAgo(1) }, now).status).toBe("critical");
  });
});

describe("spend checks", () => {
  const budget = (spent: number, over: Partial<{ refuses: boolean; resumed: boolean }> = {}) =>
    ({ name: "monthly openrouter budget", spent, limit: 10, refuses: true, resumed: false, ...over });

  test("an organization's budgets warn from 80% and are critical at the limit", () => {
    expect(rules.spendBudget([budget(5)]).status).toBe("ok");
    expect(rules.spendBudget([budget(8.5)])).toMatchObject({ status: "warning", value: 85 });
    const reached = rules.spendBudget([budget(2), budget(10)]);
    expect(reached).toMatchObject({ status: "critical", value: 100 });
    expect(reached.message).toContain("calls it covers are refused");
    expect(rules.spendBudget([budget(10, { refuses: false })]).message).not.toContain("refused");
  });

  test("a credit budget reports credits, not dollars", () => {
    const result = rules.spendBudget([{ name: "monthly signalhire credit budget", spent: 100, limit: 100, refuses: true, resumed: false, unit: "credits" }]);
    expect(result.status).toBe("critical");
    expect(result.message).toContain("100 credits of 100 credits");
  });

  test("a resumed approval budget only warns", () => {
    expect(rules.spendBudget([budget(12, { resumed: true })]).status).toBe("warning");
  });

  test("the platform cap is unknown when unset and critical once reached", () => {
    expect(rules.platformCap(3, null).status).toBe("unknown");
    expect(rules.platformCap(50, 100).status).toBe("ok");
    expect(rules.platformCap(80, 100).status).toBe("warning");
    expect(rules.platformCap(100, 100)).toMatchObject({ status: "critical", value: 100 });
  });
});

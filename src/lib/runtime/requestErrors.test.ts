import { describe, expect, test } from "bun:test";
import { recordRequestError, requestErrorCounts, requestErrorLine } from "./requestErrors";

describe("request errors", () => {
  test("the log line names the route template and digest, never the message", () => {
    const error = Object.assign(new TypeError("lead jane@acme.test not found"), { digest: "123" });
    const line = JSON.parse(requestErrorLine({ error, method: "GET", routePath: "/api/leads/[id]", routeType: "route" }, new Date("2026-12-22T00:00:00Z"), "abc"));
    expect(line).toMatchObject({ level: "error", event: "request_error", method: "GET", route: "/api/leads/[id]", errorName: "TypeError", digest: "123", commit: "abc" });
    expect(JSON.stringify(line)).not.toContain("jane@acme.test");
  });

  test("recent errors are counted in a window", () => {
    const before = requestErrorCounts(5, Date.parse("2026-12-22T00:10:00Z"));
    const quiet = console.error;
    console.error = () => {};
    try {
      recordRequestError({ error: new Error("x") }, new Date("2026-12-22T00:00:00Z"));
      recordRequestError({ error: new Error("y") }, new Date("2026-12-22T00:09:00Z"));
    } finally {
      console.error = quiet;
    }
    const after = requestErrorCounts(5, Date.parse("2026-12-22T00:10:00Z"));
    expect(after.total - before.total).toBe(2);
    expect(after.recent - before.recent).toBe(1);
  });
});

import { describe, expect, test } from "bun:test";
import { parseLedger } from "./ledger";
import { DELETION_STEPS, stepIndex } from "./steps";

const A = "8eb1e195-8db7-43d5-9833-43c3f3c564bd";
const B = "e479629f-180b-4ae0-a22a-4933947ad815";

describe("deletion ledger", () => {
  test("reads one organization per line, once, and counts what it cannot read", () => {
    const text = [
      JSON.stringify({ jobId: "j1", organizationId: A, requestedBy: "u", completedAt: "2026-12-01T00:00:00Z" }),
      "",
      "not json",
      JSON.stringify({ jobId: "j2", organizationId: "not-a-uuid" }),
      JSON.stringify({ jobId: "j3", organizationId: A }),
      JSON.stringify({ jobId: "j4", organizationId: B }),
    ].join("\r\n");
    const { entries, invalid } = parseLedger(text);
    expect(entries.map((e) => e.organizationId)).toEqual([A, B]);
    expect(invalid).toBe(2);
  });

  test("an empty ledger lists nothing", () => {
    expect(parseLedger("")).toEqual({ entries: [], invalid: 0 });
  });
});

describe("deletion steps", () => {
  test("follow plan §3.9: execution stops before anything is deleted; credentials go after outside resources and before rows; evidence last", () => {
    const keys = DELETION_STEPS.map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys[0]).toBe("disable_execution");
    expect(stepIndex("fence_workers")).toBeLessThan(stepIndex("external"));
    expect(stepIndex("inventory")).toBeLessThan(stepIndex("external"));
    expect(stepIndex("verify_external")).toBeLessThan(stepIndex("revoke_credentials"));
    expect(stepIndex("revoke_credentials")).toBeLessThan(stepIndex("delete_postgres"));
    expect(keys.at(-1)).toBe("record_evidence");
  });
});

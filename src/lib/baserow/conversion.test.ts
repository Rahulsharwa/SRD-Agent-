import { describe, expect, test } from "bun:test";
import { convertValue, rawText, summarizeConversion } from "./conversion";
import { compareVersions, pendingUpgrade } from "./blueprints/types";
import { liveFieldProblem } from "./structure";

describe("guided conversions", () => {
  test("raw Baserow values read as text: selects and links by label, false and empty as nothing", () => {
    expect(rawText({ id: 3, value: "Hot", color: "red" })).toBe("Hot");
    expect(rawText([{ id: 1, value: "A" }, { id: 2, value: "B" }])).toBe("A, B");
    expect(rawText("  ")).toBeNull();
    expect(rawText(false)).toBeNull();
    expect(rawText(12)).toBe("12");
  });

  test("numbers convert when they are numbers and fit the decimal places", () => {
    const int = { kind: "number" as const, decimals: 0 };
    expect(convertValue(int, "12")).toEqual({ outcome: "converted", value: 12 });
    expect(convertValue(int, "1,250")).toEqual({ outcome: "converted", value: 1250 });
    expect(convertValue(int, "about 10")).toMatchObject({ outcome: "lost" });
    expect(convertValue(int, "2.5")).toMatchObject({ outcome: "lost", reason: "has more than 0 decimal places" });
    expect(convertValue({ kind: "number", decimals: 2 }, "2.5")).toEqual({ outcome: "converted", value: 2.5 });
    expect(convertValue(int, null)).toEqual({ outcome: "empty" });
  });

  test("booleans, dates, emails, URLs and phones", () => {
    expect(convertValue({ kind: "boolean" }, "Yes")).toEqual({ outcome: "converted", value: true });
    expect(convertValue({ kind: "boolean" }, "no")).toEqual({ outcome: "converted", value: false });
    expect(convertValue({ kind: "boolean" }, "maybe")).toMatchObject({ outcome: "lost" });
    expect(convertValue({ kind: "date" }, "2026-03-04")).toEqual({ outcome: "converted", value: "2026-03-04" });
    expect(convertValue({ kind: "datetime" }, "2026-03-04T10:00:00Z")).toEqual({ outcome: "converted", value: "2026-03-04T10:00:00.000Z" });
    expect(convertValue({ kind: "date" }, "soon")).toMatchObject({ outcome: "lost", reason: "not a date" });
    expect(convertValue({ kind: "email" }, "Ana@Example.com")).toEqual({ outcome: "converted", value: "ana@example.com" });
    expect(convertValue({ kind: "email" }, "ana at example")).toMatchObject({ outcome: "lost" });
    expect(convertValue({ kind: "url" }, "example.com/a")).toEqual({ outcome: "converted", value: "example.com/a" });
    expect(convertValue({ kind: "phone" }, "+1 (555) 010-2000")).toMatchObject({ outcome: "converted" });
    expect(convertValue({ kind: "phone" }, "call me")).toMatchObject({ outcome: "lost" });
  });

  test("selects take only their options (case aside); links never convert from values", () => {
    const one = { kind: "single_select" as const, options: ["Hot", "Warm", "Cold"] };
    expect(convertValue(one, "hot")).toEqual({ outcome: "converted", value: "Hot" });
    expect(convertValue(one, { id: 9, value: "Warm" })).toEqual({ outcome: "converted", value: "Warm" });
    expect(convertValue(one, "Lukewarm")).toMatchObject({ outcome: "lost" });
    const many = { kind: "multiple_select" as const, options: ["A", "B"] };
    expect(convertValue(many, "b, a")).toEqual({ outcome: "converted", value: ["A", "B"] });
    expect(convertValue(many, "A, C")).toMatchObject({ outcome: "lost", reason: "not among the options: C" });
    expect(convertValue({ kind: "link" }, "Acme")).toMatchObject({ outcome: "lost" });
    expect(convertValue({ kind: "text" }, 42)).toEqual({ outcome: "converted", value: "42" });
  });

  test("a summary counts every row and lists what would be lost", () => {
    const { summary, outcomes } = summarizeConversion({ kind: "number", decimals: 0 }, [
      { id: 1, raw: "10" }, { id: 2, raw: "ten" }, { id: 3, raw: null }, { id: 4, raw: "7" },
    ]);
    expect(summary).toMatchObject({ total: 4, converted: 2, empty: 1, lost: 1 });
    expect(summary.losses).toEqual([{ rowId: 2, value: "ten", reason: "not a number" }]);
    expect(outcomes.get(4)).toEqual({ outcome: "converted", value: 7 });
  });
});

describe("blueprint versions", () => {
  test("versions compare as numbers", () => {
    expect(compareVersions("2", "1")).toBe(1);
    expect(compareVersions("1.10", "1.9")).toBe(1);
    expect(compareVersions("1", "1.0")).toBe(0);
  });

  test("an upgrade lists the notes after the workspace's version; none when current or never checked", () => {
    const blueprint = { version: "3", changes: [{ version: "2", notes: ["Adds A"] }, { version: "3", notes: ["Adds B"] }] };
    expect(pendingUpgrade(blueprint, "1")).toEqual({ from: "1", to: "3", notes: ["Adds A", "Adds B"] });
    expect(pendingUpgrade(blueprint, "2")).toEqual({ from: "2", to: "3", notes: ["Adds B"] });
    expect(pendingUpgrade(blueprint, "3")).toBeNull();
    expect(pendingUpgrade(blueprint, null)).toBeNull();
  });
});

describe("what the sync needs of a live field", () => {
  const field = { key: "employees", name: "Employees", kind: "number" as const, decimals: 0, required: false, owner: "agentsdr" as const };
  test("missing or of another type is a problem; the same or a compatible type is not", () => {
    expect(liveFieldProblem(field, undefined)).toBe("missing in Baserow");
    expect(liveFieldProblem(field, { id: 1, name: "Employees", type: "number", primary: false })).toBeNull();
    expect(liveFieldProblem(field, { id: 1, name: "Employees", type: "boolean", primary: false })).toBe("boolean instead of number");
  });
});

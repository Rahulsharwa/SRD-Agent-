import { describe, expect, test } from "bun:test";
import { chunkBounds, coerceCustomValue, customKey, mappingProblem, mapRow, suggestMapping, targetFields } from "./mapping";
import { parseImportFile } from "./parse";

const custom = [{ key: "x_industry", label: "Industry", type: "text" as const }];

describe("suggestMapping", () => {
  test("matches headers by alias, ignoring case and punctuation", () => {
    expect(suggestMapping(["E-mail Address", "First Name", "Job Title", "Company", "LinkedIn URL"], "leads")).toEqual({
      email: 0, firstName: 1, title: 2, companyName: 3, linkedinUrl: 4,
    });
  });
  test("each column feeds one field", () => {
    const mapping = suggestMapping(["Name", "Name"], "companies");
    expect(Object.values(mapping).sort()).toEqual([0]);
  });
  test("custom fields match by their label", () => {
    expect(suggestMapping(["email", "Industry"], "leads", custom)).toEqual({ email: 0, [customKey("x_industry")]: 1 });
  });
  test("suppressions take email and note", () => {
    expect(suggestMapping(["Reason", "Email"], "suppressions")).toEqual({ email: 1, note: 0 });
  });
});

describe("mappingProblem", () => {
  test("leads need an email or a LinkedIn URL", () => {
    expect(mappingProblem({ firstName: 0 }, "leads", 2)).toBe("Map a column to Email or LinkedIn URL");
    expect(mappingProblem({ linkedinUrl: 0 }, "leads", 2)).toBeNull();
  });
  test("companies need a domain", () => {
    expect(mappingProblem({ name: 0 }, "companies", 1)).toBe("Map a column to Domain");
  });
  test("rejects unknown fields and columns out of range", () => {
    expect(mappingProblem({ email: 0, password: 1 }, "leads", 2)).toBe("Unknown field: password");
    expect(mappingProblem({ email: 3 }, "leads", 2)).toBe("No such column for email");
    expect(mappingProblem({ email: -1 }, "leads", 2)).toBe("No such column for email");
  });
  test("custom fields are only allowed when registered, and never for suppressions", () => {
    expect(mappingProblem({ email: 0, [customKey("x_industry")]: 1 }, "leads", 2)).toBe("Unknown field: custom:x_industry");
    expect(mappingProblem({ email: 0, [customKey("x_industry")]: 1 }, "leads", 2, custom)).toBeNull();
    expect(targetFields("suppressions", custom).some((field) => field.key.startsWith("custom:"))).toBe(false);
  });
});

test("mapRow trims and turns blanks into null", () => {
  expect(mapRow([" a@b.co ", "", undefined], { email: 0, firstName: 1, lastName: 2 })).toEqual({ email: "a@b.co", firstName: null, lastName: null });
});

describe("coerceCustomValue", () => {
  test("numbers, currency and booleans", () => {
    expect(coerceCustomValue("number", "1,250")).toEqual({ value: 1250 });
    expect(coerceCustomValue("currency", "$9.50")).toEqual({ value: 9.5 });
    expect(coerceCustomValue("number", "lots")).toEqual({ invalid: '"lots" is not a number' });
    expect(coerceCustomValue("boolean", "Yes")).toEqual({ value: true });
    expect(coerceCustomValue("boolean", "0")).toEqual({ value: false });
    expect("invalid" in coerceCustomValue("boolean", "maybe")).toBe(true);
  });
  test("dates, multiselects, json and blanks", () => {
    expect(coerceCustomValue("date", "2026-12-12")).toEqual({ value: "2026-12-12T00:00:00.000Z" });
    expect("invalid" in coerceCustomValue("date", "someday")).toBe(true);
    expect(coerceCustomValue("multiselect", "a; b, a")).toEqual({ value: ["a", "b"] });
    expect(coerceCustomValue("json", '{"x":1}')).toEqual({ value: { x: 1 } });
    expect(coerceCustomValue("text", null)).toEqual({ value: null });
  });
});

test("chunkBounds covers every row once", () => {
  expect(chunkBounds(0)).toEqual([]);
  expect(chunkBounds(501, 250)).toEqual([{ chunk: 0, start: 0, end: 250 }, { chunk: 1, start: 250, end: 500 }, { chunk: 2, start: 500, end: 501 }]);
});

describe("parseImportFile", () => {
  const csv = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
  test("reads headers and rows as text, drops blank rows, and hashes the bytes", () => {
    const parsed = parseImportFile(csv("Email,Name\na@b.co,Ann\n,\nc@d.co,007\n"));
    expect(parsed.headers).toEqual(["Email", "Name"]);
    expect(parsed.rows).toEqual([["a@b.co", "Ann"], ["c@d.co", "007"]]);
    expect(parsed.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(parseImportFile(csv("Email,Name\na@b.co,Ann\n,\nc@d.co,007\n")).hash).toBe(parsed.hash);
  });
  test("refuses an empty file", () => {
    expect(() => parseImportFile(csv(""))).toThrow();
  });
});

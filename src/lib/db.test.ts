import { describe, expect, test } from "bun:test";
import { databaseUrl } from "./db";

describe("databaseUrl", () => {
  test("reads DATABASE_URL", () => {
    expect(databaseUrl({ DATABASE_URL: "postgres://own" })).toBe("postgres://own");
  });
  test("ignores other hosts' variables", () => {
    expect(databaseUrl({ NETLIFY_DB_URL: "postgres://netlify" })).toBeUndefined();
  });
  test("unset or empty is undefined", () => {
    expect(databaseUrl({})).toBeUndefined();
    expect(databaseUrl({ DATABASE_URL: "" })).toBeUndefined();
  });
});

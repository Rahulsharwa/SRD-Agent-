import { describe, expect, test } from "bun:test";
import { databaseUrl } from "./db";

describe("databaseUrl", () => {
  test("DATABASE_URL wins over Netlify's connection string", () => {
    expect(databaseUrl({ DATABASE_URL: "postgres://own", NETLIFY_DB_URL: "postgres://netlify" })).toBe("postgres://own");
  });
  test("falls back to NETLIFY_DB_URL", () => {
    expect(databaseUrl({ NETLIFY_DB_URL: "postgres://netlify" })).toBe("postgres://netlify");
    expect(databaseUrl({ DATABASE_URL: "", NETLIFY_DB_URL: "postgres://netlify" })).toBe("postgres://netlify");
  });
  test("neither set is undefined", () => {
    expect(databaseUrl({})).toBeUndefined();
  });
});

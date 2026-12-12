import { expect, test } from "bun:test";
import { FRESHNESS_TABLE_KEYS } from "@/lib/suppression/freshness";
import { ADAPTERS } from "./adapters.server";
import { BLOCKING_TABLE_KEYS, SYNCED_TABLES } from "./coverage";

test("every covered table has an adapter, and every adapter is covered", () => {
  const covered = Object.entries(SYNCED_TABLES).flatMap(([purpose, keys]) => keys.map((key) => `${purpose}:${key}`)).sort();
  expect(Object.keys(ADAPTERS).sort()).toEqual(covered);
});

test("the blocking tables are the suppression freshness tables", () => {
  expect([...BLOCKING_TABLE_KEYS]).toEqual([...FRESHNESS_TABLE_KEYS]);
});

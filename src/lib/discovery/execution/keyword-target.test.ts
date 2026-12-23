import { describe, expect, test } from "bun:test";
import { keywordTarget, searchPageCeiling, targetReason } from "./keyword-target";

describe("keyword target: N pages = N × 10 new people", () => {
  test("pages × 10 when no per-keyword cap is set", () => {
    expect(keywordTarget(1)).toBe(10);
    expect(keywordTarget(10, 0)).toBe(100);
    expect(keywordTarget(30, null)).toBe(300);
  });
  test("a lower per-keyword cap wins; a higher one does not raise the target", () => {
    expect(keywordTarget(10, 25)).toBe(25);
    expect(keywordTarget(10, 500)).toBe(100);
  });
  test("searches at most 3× the pages to make up for repeats", () => {
    expect(searchPageCeiling(10)).toBe(30);
  });
  test("names the limit that ended the keyword", () => {
    expect(targetReason(10, 0)).toBe("target_reached");
    expect(targetReason(10, 100)).toBe("target_reached");
    expect(targetReason(10, 25)).toBe("profile_limit");
  });
});

import { describe, expect, test } from "bun:test";
import { PREVIEW_LIMIT, previewSelectionProblem, sequenceStatus } from "./previewRules";

describe("Preview: chosen leads only", () => {
  test("nothing chosen is refused (never every lead)", () => {
    expect(previewSelectionProblem(undefined)).toBe("Choose the leads to preview.");
    expect(previewSelectionProblem([])).toBe("Choose the leads to preview.");
  });
  test("up to the limit is allowed, more is refused", () => {
    const ids = Array.from({ length: PREVIEW_LIMIT + 1 }, (_, index) => `lead-${index}`);
    expect(previewSelectionProblem(ids.slice(0, PREVIEW_LIMIT))).toBeNull();
    expect(previewSelectionProblem(ids)).toMatch(/at most 10/);
  });
  test("a repeated lead counts once", () => {
    expect(previewSelectionProblem(Array.from({ length: PREVIEW_LIMIT + 5 }, () => "same-lead"))).toBeNull();
  });
});

describe("Preview: a lead's status counts samples only", () => {
  test("five samples is previewed; sent steps do not need a sample", () => {
    expect(sequenceStatus(["sample", "sample", "sample", "sample", "sample"], null)).toBe("previewed");
    expect(sequenceStatus(["sent", "sample", "sample", "sample", "sample"], null)).toBe("previewed");
  });
  test("nothing previewed, or only sent, is not previewed", () => {
    expect(sequenceStatus(["missing", "missing", "missing", "missing", "missing"], null)).toBe("not_previewed");
    expect(sequenceStatus(["sent", "sent", "sent", "sent", "sent"], null)).toBe("not_previewed");
    expect(sequenceStatus(["sample", "missing", "missing", "missing", "missing"], null)).toBe("not_previewed");
  });
  test("writing wins, then problems (failed, held, ineligible)", () => {
    expect(sequenceStatus(["generating", "failed", "missing", "missing", "missing"], null)).toBe("writing");
    expect(sequenceStatus(["held", "missing", "missing", "missing", "missing"], null)).toBe("problem");
    expect(sequenceStatus(["sample", "failed", "sample", "sample", "sample"], null)).toBe("problem");
    expect(sequenceStatus(["sample", "sample", "sample", "sample", "sample"], "not_eligible")).toBe("problem");
  });
});

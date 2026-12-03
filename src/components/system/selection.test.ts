import { expect, test } from "bun:test";
import { emptySelection, isSelected, pageState, selectAllMatching, selectedCount, setMany, toPayload, toggle } from "./selection";

test("explicit ids: toggle, page select and count", () => {
  let selection = toggle(emptySelection, "a");
  expect(isSelected(selection, "a")).toBe(true);
  selection = setMany(selection, ["b", "c"], true);
  expect(selectedCount(selection, 100)).toBe(3);
  expect(pageState(selection, ["a", "b", "c"])).toBe("all");
  expect(pageState(selection, ["a", "d"])).toBe("some");
  selection = toggle(selection, "a");
  expect(toPayload(selection)).toEqual({ ids: ["b", "c"] });
});

test("all matching keeps exceptions instead of ids", () => {
  let selection = selectAllMatching();
  expect(selectedCount(selection, 5000)).toBe(5000);
  selection = toggle(selection, "x");
  expect(isSelected(selection, "x")).toBe(false);
  expect(isSelected(selection, "y")).toBe(true);
  expect(selectedCount(selection, 5000)).toBe(4999);
  expect(pageState(selection, ["x", "y"])).toBe("some");
  selection = setMany(selection, ["x"], true);
  expect(toPayload(selection)).toEqual({ all: true, except: [] });
  expect(pageState(emptySelection, [])).toBe("none");
});

import { describe, expect, test } from "bun:test";
import { v2ThreadComplete } from "./thread";

describe("v2ThreadComplete (F05)", () => {
  test("a first email needs no earlier thread", () => {
    expect(v2ThreadComplete([], 0)).toBe(true);
  });
  test("every earlier step sent with its message id: the follow-up may reply on it", () => {
    expect(v2ThreadComplete([{ stepNumber: 1, messageId: "<a@x>" }, { stepNumber: 2, messageId: "<b@x>" }], 2)).toBe(true);
  });
  test("a sent step without a message id would make a fake Re:", () => {
    expect(v2ThreadComplete([{ stepNumber: 1, messageId: null }], 1)).toBe(false);
  });
  test("a gap in the sent stages holds", () => {
    expect(v2ThreadComplete([{ stepNumber: 2, messageId: "<b@x>" }], 2)).toBe(false);
  });
});

import { expect, test } from "bun:test";
import { formatSlot, parseCalcomSlots, pickTwoSlots } from "./calendarSlots";

const body = { status: "success", data: {
  "2026-12-14": [{ start: "2026-12-14T05:30:00.000Z" }, { start: "2026-12-14T06:00:00.000Z" }],
  "2026-12-15": [{ start: "2026-12-15T09:00:00.000+05:30" }],
} };

test("parses Cal.com v2 slots", () => {
  expect(parseCalcomSlots(body)).toEqual(["2026-12-14T05:30:00.000Z", "2026-12-14T06:00:00.000Z", "2026-12-15T03:30:00.000Z"]);
  expect(parseCalcomSlots({ data: { slots: { "2026-12-14": [{ time: "2026-12-14T05:30:00Z" }] } } })).toEqual(["2026-12-14T05:30:00.000Z"]);
  expect(parseCalcomSlots(null)).toEqual([]);
});

test("picks two slots on different days, at least 12 hours out", () => {
  const starts = parseCalcomSlots(body);
  expect(pickTwoSlots(starts, { now: new Date("2026-12-13T10:00:00Z"), timeZone: "Asia/Kolkata" }))
    .toEqual(["2026-12-14T05:30:00.000Z", "2026-12-15T03:30:00.000Z"]);
  // Too soon for the first day: only one day left, so the first two usable.
  expect(pickTwoSlots(starts, { now: new Date("2026-12-14T00:00:00Z"), timeZone: "Asia/Kolkata" })).toEqual(["2026-12-15T03:30:00.000Z"]);
});

test("formats in the organization's time zone", () => {
  expect(formatSlot("2026-12-14T05:30:00.000Z", "Asia/Kolkata")).toBe("Monday 14 December at 11:00 (Asia/Kolkata)");
});

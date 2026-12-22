import { describe, expect, test } from "bun:test";
import { emailDays, problemRate } from "./emailStats";

describe("Emailit days", () => {
  test("every day is present, newest first, and counts from several sources add up", () => {
    const days = emailDays("2026-12-22", 3, [
      { day: "2026-12-22", firstTouch: 5, followUps: "2" },
      { day: "2026-12-22", delivered: 6, bounced: 1 },
      { day: "2026-12-20", complaints: 1, uncertain: null },
      { day: "2026-12-01", replies: 9 }, // outside the window
    ]);
    expect(days.map((d) => d.day)).toEqual(["2026-12-22", "2026-12-21", "2026-12-20"]);
    expect(days[0]).toMatchObject({ firstTouch: 5, followUps: 2, delivered: 6, bounced: 1 });
    expect(days[1].delivered).toBe(0);
    expect(days[2]).toMatchObject({ complaints: 1, uncertain: 0, replies: 0 });
  });

  test("problem rate: bounces and complaints over delivered plus bounced", () => {
    expect(problemRate(emailDays("2026-12-22", 2, []))).toBeNull();
    expect(problemRate(emailDays("2026-12-22", 1, [{ day: "2026-12-22", delivered: 97, bounced: 3, complaints: 1 }]))).toBe(4);
  });
});

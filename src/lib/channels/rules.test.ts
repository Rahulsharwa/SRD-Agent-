import { describe, expect, test } from "bun:test";
import { CHANNEL_RULES, CHANNELS, defaultValues, pickInRange, resolveValues, ruleError, ruleWarning, rulesOf, validateValues } from "./rules";

describe("registry", () => {
  test("every default is valid and inside its own bounds", () => {
    for (const channel of CHANNELS) {
      for (const rule of rulesOf(channel)) {
        expect(ruleError(rule, rule.default)).toBeNull();
        expect(ruleWarning(rule, rule.default)).toBeNull();
      }
    }
  });
  test("keys are unique within a channel", () => {
    for (const channel of CHANNELS) {
      const keys = rulesOf(channel).map((r) => r.key);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });
  test("defaults reproduce today's hardcoded behaviour", () => {
    expect(defaultValues("email")).toMatchObject({ dailySendLimit: 30, sendGapMinutes: [18, 24] });
  });
});

describe("validation", () => {
  const limit = CHANNEL_RULES.email.find((r) => r.key === "dailySendLimit")!;
  const gap = CHANNEL_RULES.email.find((r) => r.key === "sendGapMinutes")!;
  const hours = CHANNEL_RULES.email.find((r) => r.key === "sendingHours")!;
  const country = CHANNEL_RULES.general.find((rule) => rule.key === "defaultPhoneCountry")!;

  test("hard ceilings refuse a typo", () => {
    expect(ruleError(limit, 3000)).toContain("between 1 and 200");
    expect(ruleError(limit, 0)).not.toBeNull();
    expect(ruleError(limit, 12.5)).toContain("whole number");
    expect(ruleError(limit, "30")).not.toBeNull();
  });
  test("ranges must be ordered and bounded", () => {
    expect(ruleError(gap, [10, 20])).toBeNull();
    expect(ruleError(gap, [30, 20])).toContain("lowest value");
    expect(ruleError(gap, [0, 20])).not.toBeNull();
    expect(ruleError(gap, [5])).not.toBeNull();
  });
  test("warnings appear beyond the safe edge but values still save", () => {
    expect(ruleWarning(limit, 30)).toBeNull();
    expect(ruleWarning(limit, 80)).toContain("deliverability");
    expect(ruleError(limit, 80)).toBeNull();
    expect(ruleWarning(gap, [5, 8])).toContain("10 minutes");
  });
  test("hours: time zone, days and times", () => {
    expect(ruleError(hours, { timezone: "Europe/London", days: [1], start: "08:30", end: "17:00" })).toBeNull();
    expect(ruleError(hours, { timezone: "Mars/Base", days: [1], start: "08:30", end: "17:00" })).toContain("time zone");
    expect(ruleError(hours, { timezone: "UTC", days: [], start: "08:30", end: "17:00" })).toContain("at least one day");
    expect(ruleError(hours, { timezone: "UTC", days: [1], start: "9", end: "17:00" })).toContain("09:00");
    expect(ruleError(hours, { timezone: "UTC", days: [1], start: "18:00", end: "09:00" })).toContain("after the start");
  });
  test("required hours refuse null", () => {
    expect(ruleError(hours, null)).not.toBeNull();
  });
  test("country: empty or two capital letters", () => {
    expect(ruleError(country, "")).toBeNull();
    expect(ruleError(country, "IN")).toBeNull();
    expect(ruleError(country, "in")).not.toBeNull();
    expect(ruleError(country, "IND")).not.toBeNull();
  });
  test("validateValues refuses unknown keys and returns clean values", () => {
    expect(validateValues("email", { nope: 1 })).toEqual({ ok: false, error: "Unknown setting: nope" });
    expect(validateValues("email", { dailySendLimit: 500 }).ok).toBe(false);
    const ok = validateValues("email", { sendingHours: { timezone: "UTC", days: [5, 1, 1, 3], start: "09:00", end: "17:00" } });
    expect(ok).toEqual({ ok: true, values: { sendingHours: { timezone: "UTC", days: [1, 3, 5], start: "09:00", end: "17:00" } } });
  });
});

describe("resolveValues", () => {
  test("stored values override defaults; invalid or unknown ones fall back", () => {
    const resolved = resolveValues("email", { dailySendLimit: 40, sendGapMinutes: [0, 1], legacy: true });
    expect(resolved).toEqual({ ...defaultValues("email"), dailySendLimit: 40 });
  });
  test("nothing stored means today's defaults", () => {
    expect(resolveValues("email", null)).toEqual(defaultValues("email"));
  });
});

test("pickInRange stays inside the range", () => {
  for (let i = 0; i < 200; i++) {
    const n = pickInRange([3, 6]);
    expect(n >= 3 && n <= 6 && Number.isInteger(n)).toBe(true);
  }
  expect(pickInRange([5, 5])).toBe(5);
});

describe("organization day (general.timeZone, general.dayStartsAt)", () => {
  test("defaults to UTC midnight", () => {
    expect(defaultValues("general")).toEqual({ timeZone: "UTC", dayStartsAt: "00:00", defaultPhoneCountry: "", suppressionFreshnessWarningMinutes: 10, suppressionFreshnessPauseMinutes: 15,
      baserowHttpTimeoutSeconds: 20, baserowLeaseSeconds: 60, baserowMaxAttempts: 10, baserowRetryMaxMinutes: 5,
      baserowCircuitFailures: 5, baserowCircuitCooldownSeconds: 30, baserowReconcileMinutes: 5, baserowReconcileOtherMinutes: 15, baserowFullReconcileHours: 24 });
  });

  test("validates the zone and the time", () => {
    expect(validateValues("general", { timeZone: "Asia/Kolkata", dayStartsAt: "05:30" })).toEqual({ ok: true, values: { timeZone: "Asia/Kolkata", dayStartsAt: "05:30" } });
    expect(validateValues("general", { timeZone: "Mars/Olympus" }).ok).toBe(false);
    expect(validateValues("general", { timeZone: "" }).ok).toBe(false);
    expect(validateValues("general", { dayStartsAt: "24:00" }).ok).toBe(false);
    expect(validateValues("general", { dayStartsAt: "7:00" }).ok).toBe(false);
  });

  test("stores and reads legacy zone names under their current IANA name", () => {
    expect(validateValues("general", { timeZone: "Asia/Calcutta" })).toEqual({ ok: true, values: { timeZone: "Asia/Kolkata" } });
    expect(resolveValues("general", { timeZone: "Europe/Kiev" }).timeZone).toBe("Europe/Kyiv");
    expect(resolveValues("general", { timeZone: "Nowhere/Land", dayStartsAt: "nope" })).toMatchObject({ timeZone: "UTC", dayStartsAt: "00:00" });
  });
});

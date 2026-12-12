import { afterEach, describe, expect, test } from "bun:test";
import { isMigrationControlPaused, isRecoveryHeld, setRecoveryHoldOpen } from "./controls";

describe("recovery hold (plan §8)", () => {
  afterEach(() => setRecoveryHoldOpen(false));

  test("an open hold pauses every control, whatever the env says", () => {
    expect(isMigrationControlPaused("emailOutbound", {})).toBe(false);
    setRecoveryHoldOpen(true);
    expect(isRecoveryHeld({})).toBe(true);
    for (const control of ["emailOutbound", "linkedinOutbound", "whatsappOutbound", "crmAutoSend", "crmFollowUpDrafts"] as const) {
      expect(isMigrationControlPaused(control, {})).toBe(true);
    }
  });

  test("RECOVERY_HOLD in env holds before the database can be read", () => {
    expect(isRecoveryHeld({ RECOVERY_HOLD: "true" })).toBe(true);
    expect(isMigrationControlPaused("whatsappOutbound", { RECOVERY_HOLD: "1" })).toBe(true);
    expect(isRecoveryHeld({ RECOVERY_HOLD: "false" })).toBe(false);
  });

  test("releasing it resumes", () => {
    setRecoveryHoldOpen(true);
    setRecoveryHoldOpen(false);
    expect(isMigrationControlPaused("emailOutbound", {})).toBe(false);
  });
});

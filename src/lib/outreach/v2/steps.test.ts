import { describe, expect, test } from "bun:test";
import { campaignStep } from "../intelligence/types";
import { defaultContext, type CampaignContext } from "./context";
import { normalizeV2Steps, scheduleWaitDays, stageTimingLabel, v2Brief, v2DefaultSteps } from "./steps";

const context = (type: "corporate" | "event" | "occasion", patch: Partial<CampaignContext> = {}): CampaignContext =>
  ({ ...defaultContext(type, "Asia/Kolkata"), primaryOffering: "Training", objective: "Book a call", additionalInstructions: "Plain English.", ...patch });

describe("V2 stages", () => {
  test("a new V2 campaign has five valid steps whose waits follow the schedule", () => {
    const steps = v2DefaultSteps(context("corporate"));
    expect(steps).toHaveLength(5);
    for (const step of steps) expect(campaignStep.safeParse(step).success).toBe(true);
    expect(steps.map((step) => step.waitDays)).toEqual([0, 3, 4, 5, 6]);
  });

  test("event waits span the event itself before the closing follow-up", () => {
    expect(scheduleWaitDays(context("event", { eventStart: "2027-01-22", eventEnd: "2027-01-28" }))).toEqual([0, 7, 7, 5, 10]);
    expect(scheduleWaitDays(context("occasion"))).toEqual([0, 9, 7, 7, 7]);
  });

  test("exactly five stages, timing always from the schedule", () => {
    const steps = v2DefaultSteps(context("corporate")).map((step) => ({ ...step, waitDays: 40 }));
    expect(normalizeV2Steps(context("corporate"), steps).map((step) => step.waitDays)).toEqual([0, 3, 4, 5, 6]);
    expect(() => normalizeV2Steps(context("corporate"), steps.slice(0, 4))).toThrow(RangeError);
    expect(() => normalizeV2Steps(context("corporate"), [...steps, steps[0]!])).toThrow(RangeError);
  });

  test("the brief is prefilled from the context but keeps what the rep wrote", () => {
    expect(v2Brief(context("corporate"))).toMatchObject({ objective: "Book a call", positioning: "Training", instructions: "Plain English." });
    expect(v2Brief(context("corporate"), { objective: "Mine", audience: "Ops", positioning: "", claims: "", instructions: "" }))
      .toMatchObject({ objective: "Mine", audience: "Ops", positioning: "Training" });
  });

  test("timing labels", () => {
    expect(stageTimingLabel(context("corporate"), 2)).toBe("Day 7 after the first email");
    expect(stageTimingLabel(context("event"), 0)).toBe("21 days before the event");
    expect(stageTimingLabel(context("event"), 4)).toBe("2 days after the event ends");
    expect(stageTimingLabel(context("occasion"), 0)).toBe("1 day before the date");
  });
});

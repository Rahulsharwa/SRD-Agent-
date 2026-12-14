/**
 * A V2 campaign's five stages as campaign-intelligence steps (pure). The
 * stage purposes come from the package (Agent 03 §6); `waitDays` mirrors the
 * schedule for the legacy sequence column and the builder, while the actual
 * due time always comes from `timing.ts`.
 */
import type { AiStep, Brief } from "../intelligence/types";
import { V2_STAGES, V2_STAGE_COUNT, type CampaignContext } from "./context";

/** Days between consecutive stages as the schedule plans them (0 for the first). */
export function scheduleWaitDays(context: CampaignContext): number[] {
  const schedule = context.schedule;
  const points = schedule.kind === "corporate" ? [...schedule.days]
    : schedule.kind === "occasion" ? [...schedule.offsets]
    : (() => {
      const span = context.eventStart && context.eventEnd ? Math.round((Date.parse(context.eventEnd) - Date.parse(context.eventStart)) / 86_400_000) : 0;
      return [...schedule.beforeStart.map((days) => -days), span + schedule.afterEnd];
    })();
  return points.map((point, index) => index === 0 ? 0 : Math.min(60, Math.max(0, point - points[index - 1]!)));
}

export function v2DefaultSteps(context: CampaignContext): AiStep[] {
  const waits = scheduleWaitDays(context);
  return V2_STAGES.map((stage) => ({
    objective: stage.purpose,
    approach: stage.stage === 0 ? "Research-led first touch written by the First-touch agent." : "Written by the Follow-up agent from the research plan and the thread so far.",
    subjectInstructions: stage.stage === 0 ? "Name the recipient and the purpose in the subject." : "Reply on the original subject with a single \"Re:\".",
    bodyInstructions: "Follow the agent's published system prompt; Body_Text is canonical.",
    cta: stage.stage === 4 ? "A respectful close with an easy way to resume later." : "One clear, low-effort next step.",
    waitDays: waits[stage.stage] ?? 0,
    stopConditions: "Any reply, bounce, opt-out, suppression or Do Not Contact stops the sequence.",
  }));
}

/** A brief prefilled from the context; the rep can edit every field. */
export function v2Brief(context: CampaignContext, previous?: Brief): Brief {
  return {
    objective: previous?.objective || context.objective,
    audience: previous?.audience ?? "",
    positioning: previous?.positioning || context.primaryOffering,
    claims: previous?.claims ?? "",
    instructions: previous?.instructions || context.additionalInstructions,
  };
}

/** A V2 sequence keeps exactly five stages; their timing follows the schedule. */
export function normalizeV2Steps(context: CampaignContext, steps: AiStep[]): AiStep[] {
  if (steps.length !== V2_STAGE_COUNT) throw new RangeError(`A V2 campaign has exactly ${V2_STAGE_COUNT} stages: the first touch and four follow-ups.`);
  const waits = scheduleWaitDays(context);
  return steps.map((step, index) => ({ ...step, waitDays: waits[index] ?? 0 }));
}

/** When a stage is planned, in words ("Day 3 after the first email", "21 days before the event"). */
export function stageTimingLabel(context: CampaignContext, stage: number): string {
  const schedule = context.schedule;
  const days = (count: number) => `${count} day${count === 1 ? "" : "s"}`;
  if (schedule.kind === "corporate") return stage === 0 ? "Sends once the lead is due" : `Day ${schedule.days[stage]} after the first email`;
  if (schedule.kind === "event") {
    if (stage === 4) return schedule.afterEnd === 0 ? "On the day the event ends" : `${days(schedule.afterEnd)} after the event ends`;
    const before = schedule.beforeStart[stage]!;
    return before === 0 ? "On the day the event starts" : `${days(before)} before the event`;
  }
  const offset = schedule.offsets[stage]!;
  return offset === 0 ? "On the date" : offset < 0 ? `${days(-offset)} before the date` : `${days(offset)} after the date`;
}

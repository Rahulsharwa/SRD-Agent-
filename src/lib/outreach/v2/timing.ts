/**
 * When each V2 stage is due (pure, DST-safe through Intl).
 *
 * Dates are calendar days in the campaign's time zone; a date-based stage
 * becomes due at 09:00 local on its day, and the mailbox's sending hours
 * still apply on top. The due time is recomputed from the CURRENT context
 * every time it is checked — `next_send_at` is only a hint — so a changed
 * event date moves every unsent stage, and nothing sent is touched.
 *
 * No catch-up burst: a stage is never due sooner than `minGapHours` after the
 * previous send, and a stage whose window has closed (a pre-event email after
 * the event started, a wish after the occasion) is held for review as
 * `schedule_missed` instead of being sent late.
 */
import { localDate, type CampaignContext } from "./context";

export const SEND_HOUR = 9;
const DAY_MS = 86_400_000;

export function addDays(day: string, days: number) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** The offset of a zone at an instant, in minutes (positive east of UTC). */
function zoneOffsetMinutes(instant: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((part) => part.type === type)!.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((asUtc - instant.getTime()) / 60_000);
}

/**
 * The instant a local wall-clock time occurs. Two passes settle the offset
 * across a DST change; a time skipped by a spring-forward resolves to the
 * moment after the gap.
 */
export function zonedTimeToUtc(day: string, hour: number, timezone: string) {
  const naive = Date.parse(`${day}T${String(hour).padStart(2, "0")}:00:00Z`);
  const first = naive - zoneOffsetMinutes(new Date(naive), timezone) * 60_000;
  const second = naive - zoneOffsetMinutes(new Date(first), timezone) * 60_000;
  // The second guess is right unless the wall time does not exist (a spring-forward gap).
  if (naive - zoneOffsetMinutes(new Date(second), timezone) * 60_000 === second) return new Date(second);
  return new Date(Math.max(first, second));
}

export type StageTiming =
  | { status: "due"; dueAt: Date }
  | { status: "wait"; dueAt: Date }
  | { status: "hold"; reason: "date_missing" }
  | { status: "missed"; reason: "schedule_missed"; windowEnd: Date };

/** The planned local day of a stage, or null when it depends on a date the context lacks. */
export function plannedStageDay(context: CampaignContext, stage: number, firstSentAt: Date | null): string | null {
  const schedule = context.schedule;
  if (schedule.kind === "corporate") {
    if (stage === 0) return null;
    return firstSentAt ? addDays(localDate(firstSentAt, context.timezone), schedule.days[stage]!) : null;
  }
  if (schedule.kind === "event") {
    if (stage < 4) return context.eventStart ? addDays(context.eventStart, -schedule.beforeStart[stage]!) : null;
    const end = context.eventEnd ?? context.eventStart;
    return end ? addDays(end, schedule.afterEnd) : null;
  }
  return context.occasionDate ? addDays(context.occasionDate, schedule.offsets[stage]!) : null;
}

/** After this instant the stage is stale and is held, never sent late. Null: it never closes. */
export function stageWindowEnd(context: CampaignContext, stage: number): Date | null {
  const schedule = context.schedule;
  const at = (day: string) => zonedTimeToUtc(day, 0, context.timezone);
  if (schedule.kind === "corporate") return null;
  if (schedule.kind === "event") {
    if (!context.eventStart) return null;
    if (stage < 4) return at(context.eventStart);
    return at(addDays(context.eventEnd ?? context.eventStart, schedule.afterEnd + 7));
  }
  if (!context.occasionDate) return null;
  // A greeting is stale two days after the occasion; each later stage closes when the next one is planned.
  if (stage === 0) return at(addDays(context.occasionDate, Math.max(schedule.offsets[0], 0) + 2));
  if (stage < 4) return at(addDays(context.occasionDate, schedule.offsets[stage + 1]!));
  return at(addDays(context.occasionDate, schedule.offsets[4] + 7));
}

export function stageTiming(input: {
  context: CampaignContext; stage: number; now: Date;
  /** When stage 0 was accepted by the provider (corporate offsets count from it). */
  firstSentAt: Date | null;
  /** When the previous stage was accepted; null before the first send. */
  lastSentAt: Date | null;
}): StageTiming {
  const { context, stage, now, firstSentAt, lastSentAt } = input;
  const dateBased = context.schedule.kind !== "corporate";
  const day = plannedStageDay(context, stage, firstSentAt);
  if (dateBased && !day) return { status: "hold", reason: "date_missing" };
  if (!dateBased && stage > 0 && !firstSentAt) return { status: "hold", reason: "date_missing" };

  const planned = day ? zonedTimeToUtc(day, SEND_HOUR, context.timezone) : now;
  const gapReady = lastSentAt ? new Date(lastSentAt.getTime() + context.minGapHours * 3_600_000) : planned;
  const dueAt = new Date(Math.max(planned.getTime(), gapReady.getTime()));
  const windowEnd = stageWindowEnd(context, stage);
  if (windowEnd && (now >= windowEnd || dueAt >= windowEnd)) return { status: "missed", reason: "schedule_missed", windowEnd };
  return dueAt <= now ? { status: "due", dueAt } : { status: "wait", dueAt };
}

/**
 * The planned day of each of the five emails, for showing (never a send
 * countdown): a sent email's actual time; otherwise its stage day at 09:00 in
 * the campaign time zone. Before anything is sent, a Corporate sequence is
 * planned from the next 09:00 — its first email goes out once approved.
 */
export function plannedSequenceDates(context: CampaignContext, sentAt: (Date | null)[], now: Date): (Date | null)[] {
  const at = (day: string | null) => (day ? zonedTimeToUtc(day, SEND_HOUR, context.timezone) : null);
  const nextNine = () => {
    const today = localDate(now, context.timezone);
    const candidate = zonedTimeToUtc(today, SEND_HOUR, context.timezone);
    return candidate > now ? candidate : zonedTimeToUtc(addDays(today, 1), SEND_HOUR, context.timezone);
  };
  const first = sentAt[0] ?? (context.schedule.kind === "corporate" ? nextNine() : at(plannedStageDay(context, 0, null)));
  return [0, 1, 2, 3, 4].map((stage) => sentAt[stage] ?? (stage === 0 ? first : at(plannedStageDay(context, stage, first))));
}

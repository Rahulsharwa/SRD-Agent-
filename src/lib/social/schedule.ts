import { parseClockTime, wallTime, wallTimeToInstant } from "@/lib/scheduler/slots";
import { DEFAULT_SCHEDULE, type ScheduleSettings } from "./contract";

/**
 * Daily posting slots in the organization's chosen zone (default
 * Asia/Kolkata). Pure.
 *
 * A slot is a wall-clock time ("10:00") that becomes a different UTC instant
 * every day; DST is handled by the scheduler's wallTimeToInstant: a time that
 * does not exist (clocks go forward) moves forward by the gap, a time that
 * happens twice (clocks go back) is its first occurrence. Two slots that land
 * on the same instant that day (02:30 and 03:30 on a spring-forward day) are
 * one slot, never two reservations of the same moment.
 *
 * Reservation rule: one dispatch per account per slot. A content item's
 * dispatches to different accounts share a slot (one post goes out
 * everywhere at once); the same account never gets two posts at one slot.
 * The database enforces it too (social_dispatches_account_slot_uq).
 */

const DAY_MS = 86_400_000;
/** How far ahead to look for a free slot before giving up. */
export const SLOT_HORIZON_DAYS = 120;

export function normalizeSlots(slots: string[]): string[] {
  return [...new Set(slots.map((slot) => slot.trim()).filter((slot) => parseClockTime(slot)))].sort();
}

export function validTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Slot instants of the zone's calendar day `dayOffset` days after `from`'s day, ascending and distinct. */
export function slotsOnDay(settings: Pick<ScheduleSettings, "timeZone" | "slots">, from: Date, dayOffset: number): Date[] {
  const today = wallTime(settings.timeZone, from.getTime());
  const date = new Date(Date.UTC(today.year, today.month - 1, today.day) + dayOffset * DAY_MS);
  const instants = new Set<number>();
  for (const slot of normalizeSlots(settings.slots)) {
    const time = parseClockTime(slot)!;
    instants.add(wallTimeToInstant(settings.timeZone, date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), time.hour, time.minute));
  }
  return [...instants].sort((a, b) => a - b).map((ms) => new Date(ms));
}

/**
 * The first slot strictly after `after` that none of `taken` (instants this
 * account already has reserved) occupies. Null when no slot is configured
 * or the horizon is full.
 */
export function nextFreeSlot(settings: Pick<ScheduleSettings, "timeZone" | "slots">, after: Date, taken: Iterable<Date | number>): Date | null {
  if (!normalizeSlots(settings.slots).length) return null;
  const busy = new Set([...taken].map((value) => (value instanceof Date ? value.getTime() : value)));
  for (let day = 0; day <= SLOT_HORIZON_DAYS; day++) {
    for (const slot of slotsOnDay(settings, after, day)) {
      if (slot.getTime() > after.getTime() && !busy.has(slot.getTime())) return slot;
    }
  }
  return null;
}

/** "Mon 14 Dec, 10:00 IST"-style label in the slot's zone. */
export function formatSlot(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short",
  }).format(instant);
}

export function parseSchedule(value: unknown): ScheduleSettings {
  if (!value || typeof value !== "object") return DEFAULT_SCHEDULE;
  const candidate = value as Partial<ScheduleSettings>;
  const timeZone = typeof candidate.timeZone === "string" && validTimeZone(candidate.timeZone) ? candidate.timeZone : DEFAULT_SCHEDULE.timeZone;
  const slots = Array.isArray(candidate.slots) ? normalizeSlots(candidate.slots.filter((slot): slot is string => typeof slot === "string")) : DEFAULT_SCHEDULE.slots;
  return { timeZone, slots, autoPost: candidate.autoPost === true };
}

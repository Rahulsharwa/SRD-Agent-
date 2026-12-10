// Pure half of the two-option close: Cal.com's free slots → two offerable times.
// The request lives in calendarSlots.server.ts.

/** Start times (ISO) from Cal.com's /v2/slots answer: `{ data: { "2026-12-14": [{ start }] } }`; older shapes are tolerated. */
export function parseCalcomSlots(body: unknown): string[] {
  const root = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const data = (root.data && typeof root.data === "object" ? root.data : root) as Record<string, unknown>;
  const days = (data.slots && typeof data.slots === "object" ? data.slots : data) as Record<string, unknown>;
  const starts: string[] = [];
  for (const value of Object.values(days)) {
    if (!Array.isArray(value)) continue;
    for (const slot of value) {
      const start = typeof slot === "string" ? slot : slot && typeof slot === "object" ? (slot as Record<string, unknown>).start ?? (slot as Record<string, unknown>).time : null;
      if (typeof start === "string" && !Number.isNaN(Date.parse(start))) starts.push(new Date(start).toISOString());
    }
  }
  return [...new Set(starts)].sort();
}

/** The local calendar day of an instant in a time zone ("2026-12-14"). */
const localDay = (iso: string, timeZone: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));

/**
 * Two slots to offer: at least `leadHours` from now, on two different days
 * when possible (the first slot of the earliest two days), else the first two.
 */
export function pickTwoSlots(starts: readonly string[], options: { now: Date; timeZone: string; leadHours?: number }): string[] {
  const earliest = options.now.getTime() + (options.leadHours ?? 12) * 3_600_000;
  const usable = starts.filter((start) => Date.parse(start) >= earliest);
  const byDay = new Map<string, string>();
  for (const start of usable) {
    const day = localDay(start, options.timeZone);
    if (!byDay.has(day)) byDay.set(day, start);
  }
  const spread = [...byDay.values()].slice(0, 2);
  return spread.length === 2 ? spread : usable.slice(0, 2);
}

/** "Tuesday 15 December at 11:00 (Asia/Kolkata)" */
export function formatSlot(iso: string, timeZone: string) {
  const date = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "long", day: "numeric", month: "long" }).format(new Date(iso));
  const time = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
  return `${date} at ${time} (${timeZone})`;
}

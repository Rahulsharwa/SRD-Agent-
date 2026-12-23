/**
 * Emailit delivery per day for Settings → Monitoring (docs/deploy-oci.md §9).
 * Pure: merges the per-day counts emailStats.server.ts reads from existing
 * tables into one row per day, newest first, with every day present.
 */

export const EMAIL_STAT_FIELDS = ["firstTouch", "followUps", "delivered", "bounced", "complaints", "replies", "unsubscribes", "uncertain"] as const;
export type EmailStatField = (typeof EMAIL_STAT_FIELDS)[number];
export type EmailDay = { day: string } & Record<EmailStatField, number>;

/** `days` calendar days ending on `today` (YYYY-MM-DD in the organization's time zone), newest first. */
export function emailDays(today: string, days: number, rows: ({ day: string } & Partial<Record<EmailStatField, number | string | null>>)[]): EmailDay[] {
  const empty = (day: string): EmailDay => ({ day, firstTouch: 0, followUps: 0, delivered: 0, bounced: 0, complaints: 0, replies: 0, unsubscribes: 0, uncertain: 0 });
  const byDay = new Map<string, EmailDay>();
  const start = Date.parse(`${today}T00:00:00Z`);
  for (let i = 0; i < days; i++) {
    const day = new Date(start - i * 86_400_000).toISOString().slice(0, 10);
    byDay.set(day, empty(day));
  }
  for (const row of rows) {
    const target = byDay.get(row.day);
    if (!target) continue;
    for (const field of EMAIL_STAT_FIELDS) target[field] += Number(row[field] ?? 0) || 0;
  }
  return [...byDay.values()];
}

/** Bounces and complaints as a share of delivered plus bounced, the rate providers judge a sender by. */
export function problemRate(days: EmailDay[]): number | null {
  const reached = days.reduce((n, d) => n + d.delivered + d.bounced, 0);
  if (!reached) return null;
  const problems = days.reduce((n, d) => n + d.bounced + d.complaints, 0);
  return Math.round((problems / reached) * 1000) / 10;
}

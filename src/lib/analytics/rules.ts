/**
 * Analytics rules, pure (docs/baserow-cloud/plan.md §3.7): which provider
 * events count as what, which day a moment belongs to in an organization's
 * time zone, the keys the roll-ups carry into Baserow, and the "first … at"
 * rule (a late but earlier event wins, and may move a metric to another day).
 */
import type { AnalyticsChannel, EmailEventType } from "./schema";

/** Emailit's delivery statuses (email.<status>) → our event types; null = not an analytics event. */
export function emailEventTypeFor(providerStatus: string): EmailEventType | null {
  const status = providerStatus.replace(/^email\./, "");
  switch (status) {
    case "delivered": return "delivered";
    case "loaded": case "opened": return "opened";
    case "clicked": return "clicked";
    case "bounced": return "bounced";
    case "complained": return "complained";
    case "unsubscribed": return "unsubscribed";
    default: return null;
  }
}

/** A provider's own "automated open" marker, when it sends one. Such opens are counted and flagged. */
export function isMachineEvent(object: Record<string, unknown> | null | undefined): boolean {
  if (!object) return false;
  return ["is_bot", "bot", "machine", "is_machine", "machine_open", "apple_mpp"].some((key) => object[key] === true || object[key] === "true");
}

/** "YYYY-MM-DD" of a moment in a time zone (UTC when the zone is unknown). */
export function dayIn(at: Date, timeZone: string): string {
  const format = (zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  try { return format(timeZone); } catch { return format("UTC"); }
}

/** LEAST with nulls ignored: the earlier of two moments. */
export function earlier(a: Date | null | undefined, b: Date | null | undefined): Date | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a.getTime() <= b.getTime() ? a : b;
}

/**
 * The days whose counts change when a "first … at" goes from `before` to
 * `after` (after = earlier(before, incoming)): none when it did not move, the
 * new day when it was unset, and both days when it moved across a day boundary.
 */
export function affectedDays(before: Date | null, after: Date | null, timeZone: string): string[] {
  if (!after || (before && before.getTime() === after.getTime())) return [];
  const next = dayIn(after, timeZone);
  if (!before) return [next];
  const previous = dayIn(before, timeZone);
  return previous === next ? [next] : [previous, next];
}

/** The category keys a positive reply carries (its current classification). */
export const POSITIVE_CATEGORY_KEYS = ["interested", "customer"] as const;

export type DailyKey = { campaignId: string; channel: AnalyticsChannel; day: string };
export const dailyKey = (k: DailyKey) => `daily:${k.campaignId}:${k.channel}:${k.day}`;
export function parseDailyKey(key: string): DailyKey | null {
  const m = /^daily:([0-9a-f-]{36}):(email|linkedin|whatsapp|calling|social):(\d{4}-\d{2}-\d{2})$/.exec(key);
  return m ? { campaignId: m[1], channel: m[2] as AnalyticsChannel, day: m[3] } : null;
}

export type UsageKey = { provider: string; action: string; day: string };
export const usageKey = (k: UsageKey) => `usage:${k.provider}:${k.action}:${k.day}`;
export function parseUsageKey(key: string): UsageKey | null {
  const m = /^usage:([^:]+):(.+):(\d{4}-\d{2}-\d{2})$/.exec(key);
  return m ? { provider: m[1], action: m[2], day: m[3] } : null;
}

/** api_usage_events.provider → the API Usage table's Provider options. */
const PROVIDER_LABELS: Record<string, string> = {
  openrouter: "OpenRouter", emailit: "Emailit", gmail: "Gmail", unipile: "Unipile", zernio: "Zernio", apify: "Apify",
  signalhire: "SignalHire", emailverify: "EmailVerify", "email-verify": "EmailVerify", apollo: "Apollo", baserow: "Baserow",
};
export const providerLabel = (provider: string) => PROVIDER_LABELS[provider.toLowerCase()] ?? "Other";

export const CHANNEL_LABEL: Record<AnalyticsChannel, string> = { email: "Email", linkedin: "LinkedIn", whatsapp: "WhatsApp", calling: "Calling", social: "Social" };

/** Days from `from` to `to` inclusive ("YYYY-MM-DD"). */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  const end = Date.parse(`${to}T00:00:00Z`);
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= end && out.length < 1000; t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

export const METRIC_KEYS = ["sent", "delivered", "uniqueOpens", "uniqueClicks", "replies", "positiveReplies", "bounces", "unsubscribes", "meetings"] as const;
export type MetricKey = typeof METRIC_KEYS[number];
export type DayMetrics = Record<MetricKey, number>;
export const emptyMetrics = (): DayMetrics => Object.fromEntries(METRIC_KEYS.map((k) => [k, 0])) as DayMetrics;
export const sameMetrics = (a: DayMetrics, b: DayMetrics) => METRIC_KEYS.every((k) => a[k] === b[k]);

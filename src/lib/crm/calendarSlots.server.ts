import "server-only";

import { listCalcomBookingLinks } from "@/lib/calls/aiCampaigns/bookingLinks.server";
import { getPlatformCredentials } from "@/lib/platform/credentials";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import { formatSlot, parseCalcomSlots, pickTwoSlots } from "./calendarSlots";

const CACHE_MS = 5 * 60_000;
const cache = new Map<string, { at: number; slots: string[] }>();
const urlKey = (value: string) => value.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[?#].*$/, "").replace(/\/+$/, "");

/**
 * Two free times on the organization's Cal.com booking page (crm_settings.booking_url),
 * formatted in its time zone, for a draft's two-option close. Needs the Cal.com
 * integration's API key and an event type whose booking URL is that page. Never
 * throws: no key, no match or a Cal.com failure is simply no slots.
 */
export async function bookingPageSlots(bookingUrl: string | null | undefined, timeZone: string, now = new Date()): Promise<string[]> {
  if (!bookingUrl?.trim()) return [];
  const key = `${currentOrganizationId()}|${urlKey(bookingUrl)}|${timeZone}`;
  const hit = cache.get(key);
  if (hit && now.getTime() - hit.at < CACHE_MS) return hit.slots;
  const slots = await fetchSlots(bookingUrl, timeZone, now).catch(() => []);
  cache.set(key, { at: now.getTime(), slots });
  return slots;
}

async function fetchSlots(bookingUrl: string, timeZone: string, now: Date) {
  const credentials = await getPlatformCredentials("calcom");
  if (!credentials?.apiKey) return [];
  const links = await listCalcomBookingLinks();
  if (links.status !== "ok") return [];
  const eventType = links.links.find((link) => urlKey(link.url) === urlKey(bookingUrl));
  if (!eventType) return [];
  const query = new URLSearchParams({
    eventTypeId: String(eventType.id), timeZone,
    start: now.toISOString().slice(0, 10), end: new Date(now.getTime() + 8 * 86_400_000).toISOString().slice(0, 10),
  });
  const response = await fetch(`https://api.cal.com/v2/slots?${query}`, {
    headers: { Authorization: `Bearer ${credentials.apiKey}`, "cal-api-version": "2024-09-04", accept: "application/json" },
    signal: AbortSignal.timeout(6_000), cache: "no-store",
  });
  if (!response.ok) return [];
  const picked = pickTwoSlots(parseCalcomSlots(await response.json().catch(() => null)), { now, timeZone });
  return picked.length === 2 ? picked.map((start) => formatSlot(start, timeZone)) : [];
}

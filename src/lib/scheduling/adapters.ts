import "server-only";

import { auth as googleAuth, calendar as googleCalendarApi } from "@googleapis/calendar";
import { z } from "zod";
import { requirePlatformCredentials } from "@/lib/platform/credentials";
import { googleServiceAccount } from "@/lib/platform/clients";
import { availableGoogleSlots } from "./policy";

export class SchedulingError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

const calendlyOrigin = "https://api.calendly.com";
const queryPath = /^[a-z_]+(?:\/[\w-]+)*$/;
export function calendlyPath(uri: string, resource: string) {
  const url = new URL(uri);
  const path = url.pathname.slice(1);
  if (url.origin !== calendlyOrigin || url.username || url.password || url.search || url.hash ||
    !queryPath.test(path) || !path.startsWith(resource + "/")) {
    throw new SchedulingError("Invalid Calendly resource.");
  }
  return path;
}

export function httpsLink(value?: string | null) {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export async function calendly<T>(token: string, path: string, schema: z.ZodType<T>, body?: unknown, query?: Record<string, string>) {
  if (!queryPath.test(path)) throw new SchedulingError("Invalid Calendly endpoint.");
  const url = new URL(path, calendlyOrigin + "/");
  if (query) url.search = new URLSearchParams(query).toString();
  const response = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new SchedulingError(`Calendly returned HTTP ${response.status}.`, response.status);
  }
  return schema.parse(response.status === 204 ? undefined : await response.json());
}

const eventType = z.object({ uri: z.string(), name: z.string(), duration: z.number().positive(),
  scheduling_url: z.string(), active: z.boolean(), locations: z.array(z.object({ kind: z.string() })).nullish() });
export const calendlyEvent = z.object({ uri: z.string(), start_time: z.iso.datetime(), end_time: z.iso.datetime(),
  event_type: z.string(), status: z.string(), location: z.object({ join_url: z.string().nullish() }).nullish() });
export const calendlyInvitee = z.object({ uri: z.string(), event: z.string(), email: z.email(),
  status: z.string(), reschedule_url: z.string().nullish(), cancel_url: z.string().nullish(),
  tracking: z.object({ utm_content: z.string().nullish() }).nullish(), old_invitee: z.string().nullish() });

export async function calendlyProfile(token: string) {
  return (await calendly(token, "users/me", z.object({ resource: z.object({
    uri: z.string(), current_organization: z.string(), name: z.string(),
  }) }))).resource;
}

export async function calendlyTypes(token: string) {
  const user = await calendlyProfile(token);
  const types = [];
  let page: string | undefined;
  do {
    const result = await calendly(token, "event_types", z.object({ collection: z.array(eventType),
      pagination: z.object({ next_page_token: z.string().nullish() }) }), undefined,
    { user: user.uri, active: "true", count: "100", ...(page ? { page_token: page } : {}) });
    types.push(...result.collection.filter((item) => item.active));
    page = result.pagination.next_page_token ?? undefined;
  } while (page && types.length < 500);
  return types;
}

export async function calendlySlots(token: string, type: string, start: string, end: string) {
  const { collection } = await calendly(token, "event_type_available_times", z.object({
    collection: z.array(z.object({ start_time: z.iso.datetime(), status: z.string() })),
  }), undefined, { event_type: type, start_time: start, end_time: end });
  return collection.filter((slot) => slot.status === "available").map((slot) => new Date(slot.start_time).toISOString());
}

export async function googleCalendar(subject: string) {
  const key = googleServiceAccount(await requirePlatformCredentials("google"));
  return googleCalendarApi({ version: "v3", auth: new googleAuth.JWT({
    email: key.client_email, key: key.private_key, subject,
    scopes: ["https://www.googleapis.com/auth/calendar.events", "https://www.googleapis.com/auth/calendar.freebusy"],
  }) });
}

export async function googleSlots(subject: string, start: string, end: string, duration: number) {
  const calendar = await googleCalendar(subject);
  const { data } = await calendar.freebusy.query({ requestBody: { timeMin: start, timeMax: end, items: [{ id: "primary" }] } }, { timeout: 8000 });
  const result = data.calendars?.primary;
  if (!result || result.errors?.length || !result.busy) throw new SchedulingError("Google Calendar availability is unavailable.");
  return availableGoogleSlots(Date.parse(start), Date.parse(end), duration, result.busy.map((item) => ({ start: item.start ?? "", end: item.end ?? "" })));
}

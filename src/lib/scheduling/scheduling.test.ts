import { afterEach, expect, mock, test } from "bun:test";
import { createHmac } from "node:crypto";
import { availableGoogleSlots, canOfferBookingLink, resolveProvider } from "./policy";
import { validCalendlySignature } from "./signature";
import { calendlyPath, calendlySlots, httpsLink } from "./adapters";

test("Calendly wins with either Google state and remains selected during an outage", () => {
  expect(resolveProvider(true, false)).toBe("calendly");
  expect(resolveProvider(true, true)).toBe("calendly");
  expect(resolveProvider(false, true)).toBe("google");
  expect(resolveProvider(false, false)).toBeNull();
  expect(canOfferBookingLink(resolveProvider(true, true), true)).toBe(false);
  expect(canOfferBookingLink(resolveProvider(true, true), false)).toBe(true);
});

test("Google availability excludes overlapping windows and rejects invalid provider data", () => {
  const from = Date.parse("2027-01-01T09:00:00Z");
  const to = Date.parse("2027-01-01T10:30:00Z");
  expect(availableGoogleSlots(from, to, 1800000, [{ start: "2027-01-01T09:20:00Z", end: "2027-01-01T10:00:00Z" }]))
    .toEqual([{ start: "2027-01-01T10:00:00.000Z", end: "2027-01-01T10:30:00.000Z" }]);
  expect(() => availableGoogleSlots(from, to, 1800000, [{ start: "", end: "" }])).toThrow();
});

test("Calendly verification uses original bytes and rejects forged or expired signatures", () => {
  const body = Buffer.from('{"name":"Zoë"}');
  const seconds = "1800000000";
  const signature = createHmac("sha256", "secret").update(seconds + ".").update(body).digest("hex");
  const header = `t=${seconds},v1=${signature}`;
  const now = Number(seconds) * 1000;
  expect(validCalendlySignature(header, body, "secret", now)).toBe(true);
  expect(validCalendlySignature(header, Buffer.from("{}"), "secret", now)).toBe(false);
  expect(validCalendlySignature(header, body, "other", now)).toBe(false);
  expect(validCalendlySignature(header, body, "secret", now + 301000)).toBe(false);
});

test("provider URLs cannot redirect authenticated requests to another host", () => {
  expect(calendlyPath("https://api.calendly.com/scheduled_events/test/invitees/id", "scheduled_events")).toBe("scheduled_events/test/invitees/id");
  expect(() => calendlyPath("https://api.calendly.com.evil.invalid/scheduled_events/test", "scheduled_events")).toThrow();
  expect(() => calendlyPath("https://api.calendly.com/scheduled_events/test?redirect=1", "scheduled_events")).toThrow();
  expect(httpsLink("javascript:alert(1)")).toBeNull();
});

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
test("Calendly availability normalizes available slots and surfaces a rate limit without contacting Google", async () => {
  const provider = mock(async () => Response.json({ collection: [
    { status: "available", start_time: "2027-01-01T09:00:00Z" },
    { status: "unavailable", start_time: "2027-01-01T10:00:00Z" },
  ] }));
  globalThis.fetch = provider as unknown as typeof fetch;
  const type = "https://api.calendly.com/event_types/test";
  expect(await calendlySlots("test-token", type, "2027-01-01T08:00:00Z", "2027-01-01T11:00:00Z"))
    .toEqual(["2027-01-01T09:00:00.000Z"]);
  provider.mockImplementation(async () => new Response(null, { status: 429 }));
  await expect(calendlySlots("test-token", type, "2027-01-01T08:00:00Z", "2027-01-01T11:00:00Z")).rejects.toMatchObject({ status: 429 });
  expect(provider).toHaveBeenCalledTimes(2);
});

test("prospect confirmation tokens expire and cannot move between proposals or workspaces", async () => {
  const { confirmationToken, validConfirmationToken } = await import("./confirmation");
  const now = 1800000000000;
  const token = confirmationToken("secret", "workspace", "proposal", now);
  expect(validConfirmationToken("secret", "workspace", "proposal", token, now)).toBe(true);
  expect(validConfirmationToken("secret", "other", "proposal", token, now)).toBe(false);
  expect(validConfirmationToken("secret", "workspace", "other", token, now)).toBe(false);
  expect(validConfirmationToken("secret", "workspace", "proposal", token, now + 48 * 3600000)).toBe(false);
});

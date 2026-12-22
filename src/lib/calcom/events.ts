/**
 * Cal.com booking links and webhook deliveries (pure). A booking link carries
 * the record's booking code in its metadata (`metadata[c]=…`), so a booking
 * names its CRM record (src/lib/crm/meetings.ts). Moved out of the retired
 * AI calling engine (docs/cleanup-plan.md).
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * The metadata key a booking link carries (`metadata[c]=k7p2`): the lead's
 * booking code (crm_records.booking_code), so the booking names
 * its lead. One letter and a short code keep the link short, and the link
 * carries nothing else about the person: it may be forwarded.
 */
export const CALCOM_BOOKING_METADATA = "c";
/** Links sent before the booking code carried the contact's UUID under this key; their bookings still match. */
export const LEGACY_CALCOM_CONTACT_METADATA = "agentsdrContact";

/** Booking codes: lowercase letters and digits without look-alikes (0/o, 1/l/i). */
export const BOOKING_CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
export const BOOKING_CODE_LENGTH = 4;
const BOOKING_CODE_PATTERN = /^[a-z0-9]{3,12}$/;

/** A random booking code of `length` characters (`random` for the tests). */
export function newBookingCode(length = BOOKING_CODE_LENGTH, random: () => number = Math.random): string {
  let code = "";
  for (let i = 0; i < length; i += 1) code += BOOKING_CODE_ALPHABET[Math.floor(random() * BOOKING_CODE_ALPHABET.length)];
  return code;
}

/**
 * The campaign's booking page with the lead's booking code in the booking's
 * metadata (Cal.com: `metadata[key]=value`). Null if the URL is not http(s).
 */
export function bookingLinkFor(bookingUrl: string, bookingCode: string): string | null {
  let url: URL;
  try {
    url = new URL(bookingUrl.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  url.searchParams.set(`metadata[${CALCOM_BOOKING_METADATA}]`, bookingCode);
  // Cal.com reads the brackets either way; unescaped they read better in a message.
  return url.toString().replace(/metadata%5B([A-Za-z]+)%5D=/g, "metadata[$1]=");
}

/** x-cal-signature-256: the hex HMAC-SHA256 of the raw body with the webhook's secret. */
export function calcomSignatureValid(rawBody: string, signature: string | null, secret: string): boolean {
  if (!signature || !secret) return false;
  const given = signature.trim().replace(/^sha256=/i, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(given)) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  return timingSafeEqual(Buffer.from(given, "hex"), Buffer.from(expected, "hex"));
}

export type CalcomBookingEvent = {
  kind: "booked" | "cancelled";
  /** Cal.com's booking uid. */
  uid: string | null;
  startTime: Date | null;
  endTime: Date | null;
  /**
   * On a reschedule, the uid of the booking it replaces (Cal.com sends
   * `rescheduleUid`, older payloads `fromReschedule`); null otherwise.
   */
  rescheduleUid: string | null;
  /** The lead's booking code from the link's metadata. */
  bookingCode: string | null;
  /** A contact id from links sent before booking codes (old AI-calling links). */
  contactId: string | null;
  emails: string[];
  phones: string[];
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  // Cal.com's `responses` hold { label, value } objects.
  const inner = record(value)?.value;
  return typeof inner === "string" && inner.trim() ? inner.trim() : null;
}

function calcomTime(value: unknown): Date | null {
  const raw = text(value);
  const ms = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/**
 * The parts of a Cal.com webhook delivery the engine acts on; null for an
 * event it ignores (anything but booking created / rescheduled / cancelled).
 */
export function parseCalcomEvent(body: unknown): CalcomBookingEvent | null {
  const root = record(body);
  if (!root) return null;
  const trigger = typeof root.triggerEvent === "string" ? root.triggerEvent : "";
  const kind = trigger === "BOOKING_CREATED" || trigger === "BOOKING_RESCHEDULED" ? "booked" : trigger === "BOOKING_CANCELLED" ? "cancelled" : null;
  if (!kind) return null;
  const payload = record(root.payload) ?? {};
  const metadata = record(payload.metadata) ?? {};
  const responses = record(payload.responses) ?? {};
  const attendees = Array.isArray(payload.attendees) ? payload.attendees.map(record).filter((a): a is Record<string, unknown> => a !== null) : [];

  const code = text(metadata[CALCOM_BOOKING_METADATA])?.toLowerCase() ?? null;
  const contact = text(metadata[LEGACY_CALCOM_CONTACT_METADATA]);
  const emails = new Set<string>();
  const phones = new Set<string>();
  for (const value of [responses.email, ...attendees.map((a) => a.email)]) {
    const email = text(value);
    if (email && email.includes("@")) emails.add(email.toLowerCase());
  }
  for (const value of [responses.attendeePhoneNumber, payload.smsReminderNumber, ...attendees.map((a) => a.phoneNumber)]) {
    const phone = text(value);
    if (phone) phones.add(phone);
  }
  const uid = text(payload.uid);
  const rescheduleUid = trigger === "BOOKING_RESCHEDULED" ? text(payload.rescheduleUid) ?? text(payload.fromReschedule) : null;
  return {
    kind,
    uid,
    startTime: calcomTime(payload.startTime),
    endTime: calcomTime(payload.endTime),
    rescheduleUid: rescheduleUid && rescheduleUid !== uid ? rescheduleUid : null,
    bookingCode: code && BOOKING_CODE_PATTERN.test(code) ? code : null,
    contactId: contact && UUID_PATTERN.test(contact) ? contact : null,
    emails: [...emails],
    phones: [...phones],
  };
}

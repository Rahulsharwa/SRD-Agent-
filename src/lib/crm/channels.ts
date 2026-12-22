/**
 * The channels a CRM conversation, message or draft runs on, and the
 * per-channel facts the CRM needs in more than one place. Pure and
 * client-safe; schema.ts re-exports the type. Every switch here is
 * exhaustive, so adding a channel fails the build until each one says what
 * the new channel does.
 *
 * "whatsapp" was WhatsApp messaging and calling, both retired in December
 * 2026: old records and messages on it stay readable; nothing new is sent.
 */
export const CRM_CHANNELS = ["email", "linkedin", "whatsapp"] as const;
export type CrmChannel = (typeof CRM_CHANNELS)[number];

export function isCrmChannel(value: unknown): value is CrmChannel {
  return typeof value === "string" && (CRM_CHANNELS as readonly string[]).includes(value);
}

export function crmChannelLabel(channel: CrmChannel): string {
  switch (channel) {
    case "email":
      return "Email";
    case "linkedin":
      return "LinkedIn";
    case "whatsapp":
      return "WhatsApp";
  }
}

/** Who delivers a CRM draft on this channel (crm_send_attempts.provider). */
export function crmChannelSendProvider(channel: CrmChannel): "gmail" | "unipile" {
  switch (channel) {
    case "email":
      return "gmail";
    case "linkedin":
    case "whatsapp":
      return "unipile";
  }
}

/** Whether a message on this channel carries a subject line. */
export function crmChannelHasSubject(channel: CrmChannel): boolean {
  switch (channel) {
    case "email":
      return true;
    case "linkedin":
    case "whatsapp":
      return false;
  }
}

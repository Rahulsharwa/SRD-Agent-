/**
 * AI calling is turned off in this release (V3 plan, spec §19): the AI voice
 * agent places no call, answers no call-back, mints no session and rehearses
 * nothing. A code change, never a setting or env var, brings it back.
 *
 * What stays: a rep calling from their browser, "Call now" and the rep dialer
 * through a calling station, WhatsApp messaging (Unipile and stations), call
 * history and recordings. No data is deleted.
 *
 * Import-free, so client components can read it too.
 */
export const AI_CALLING_AVAILABLE: boolean = false;

export const AI_CALLING_OFF_MESSAGE = "AI calling is turned off. A rep can still call, and WhatsApp messages still send.";

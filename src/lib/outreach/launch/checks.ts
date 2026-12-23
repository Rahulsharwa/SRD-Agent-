import { testRecipientAllowed, type TestMode } from "@/lib/outbound/testMode";

/**
 * The launch gate's sending and recipient rules, decided from facts the
 * server gathered (review.ts). Pure and client-safe: the Review & Launch page
 * renders exactly these checks, and "Start sending" (PATCH status=active)
 * re-runs the same function, so the page and the server can never disagree.
 *
 * Requirements depend on the campaign's provider:
 *
 * - Emailit: a connected Emailit sender whose API key Emailit accepts, whose
 *   sending domain Emailit reports verified, with a positive daily limit, and
 *   a signed webhook (Emailit's only path for replies, bounces and
 *   complaints, so without it a reply would not stop the follow-ups).
 *   Google Workspace is not involved.
 * - Google Workspace: the Google integration plus at least one selected,
 *   connected Gmail mailbox with a positive daily limit.
 *
 * Every provider needs the public HTTPS address for unsubscribe links.
 */

/** Where a check is fixed: a builder step, or a page elsewhere in the app. */
export type LaunchFix = { step: "setup" | "audience" | "brief" | "sequence" | "preview" | "review"; label: string } | { href: string; label: string };
export type LaunchGroup = "Strategy" | "Schedule" | "Sending" | "Replies" | "AI setup" | "Recipients" | "Environment";
export type LaunchCheck = { id: string; group: LaunchGroup; message: string; fix?: LaunchFix };

/** Emailit's own cap per workspace per day (emailit.com/docs/learn/sending-limits); a mailbox limit above it cannot be used. */
export const EMAILIT_WORKSPACE_DAILY_LIMIT = 5000;

/** What the last live call to Emailit said about the key and the sending domain. */
export type EmailitLiveCheck = "ok" | "key_rejected" | "unreachable" | "domain_unverified";

export type SenderFacts = {
  /** Emailit when the campaign has an Emailit sender, else Google Workspace (the campaign's mailbox pool). */
  provider: "emailit" | "gmail";
  emailit: null | {
    email: string; status: string; apiVerified: boolean; sendingVerified: boolean; dailySendLimit: number;
    /** A webhook id and signing secret are saved and Emailit has delivered at least one signed event. */
    webhookReady: boolean; webhookSaved: boolean;
    live: EmailitLiveCheck;
  };
  gmail: { googleConnected: boolean; selected: { email: string; status: string; dailySendLimit: number }[] };
  /** Senders the organization could choose, so "choose one" and "connect one" are told apart. */
  available: { emailit: number; gmail: number };
  publicHttps: boolean;
};

/** An event or occasion campaign times every email from its date, so it cannot start without one. */
export function scheduleChecks(context: { campaignType: string; eventStart: string | null; occasionDate: string | null } | null): LaunchCheck[] {
  const fix: LaunchFix = { step: "setup", label: "Set the date" };
  if (context?.campaignType === "event" && !context.eventStart) return [{ id: "schedule-date", group: "Schedule", fix, message: "Set the event's start date: every email is timed from it." }];
  if (context?.campaignType === "occasion" && !context.occasionDate) return [{ id: "schedule-date", group: "Schedule", fix, message: "Set the occasion's date: every email is timed from it." }];
  return [];
}

export function sendingChecks(facts: SenderFacts): LaunchCheck[] {
  const checks: LaunchCheck[] = [];
  const choose: LaunchFix = { step: "setup", label: "Choose a sender" };
  if (!facts.publicHttps) {
    checks.push({ id: "public-url", group: "Environment",
      message: "Unsubscribe links need the app's public HTTPS address: set BETTER_AUTH_URL (or NEXT_PUBLIC_APP_URL) to it where the app is deployed." });
  }
  if (facts.provider === "emailit") {
    const sender = facts.emailit;
    if (!sender) return [...checks, { id: "emailit-missing", group: "Sending", message: "This campaign's Emailit sender no longer exists. Choose another sender.", fix: choose }];
    const connections: LaunchFix = { href: "/outreach/emailit", label: "Open Emailit connections" };
    if (sender.status === "disabled") checks.push({ id: "emailit-disabled", group: "Sending", message: `The Emailit sender ${sender.email} is disconnected. Reconnect it or choose another sender.`, fix: connections });
    else if (sender.live === "key_rejected") checks.push({ id: "emailit-key", group: "Sending", message: `Emailit rejected the API key for ${sender.email}. Save a valid Full Access key.`, fix: connections });
    else if (sender.live === "unreachable" && !(sender.apiVerified && sender.sendingVerified)) {
      checks.push({ id: "emailit-unreachable", group: "Sending", message: "Emailit could not be reached to verify this sender. Re-check in a minute.", fix: connections });
    } else if (sender.live === "domain_unverified" || !sender.sendingVerified) {
      checks.push({ id: "emailit-domain", group: "Sending", message: `Emailit does not report ${sender.email.split("@")[1]} as a verified sending domain. Finish its DNS records in Emailit, then verify it.`, fix: connections });
    } else if (sender.status !== "connected" || !sender.apiVerified) {
      checks.push({ id: "emailit-api", group: "Sending", message: `Verify the Emailit API key for ${sender.email}.`, fix: connections });
    }
    if (sender.dailySendLimit <= 0) checks.push({ id: "emailit-limit", group: "Sending", message: `Give ${sender.email} a daily limit above 0.`, fix: { href: "/settings/email-accounts", label: "Set the daily limit" } });
    if (!sender.webhookReady) {
      checks.push({ id: "emailit-webhook", group: "Replies", fix: connections, message: sender.webhookSaved
        ? "Emailit has not delivered a signed webhook event yet. Send its test event from the connection page: replies, bounces and complaints reach AgentSDR only through it."
        : "Add the Emailit webhook (ID and signing secret) on the connection page: replies, bounces and complaints reach AgentSDR only through it, so without it a reply would not stop the follow-ups." });
    }
    return checks;
  }
  const usable = facts.gmail.selected.filter((mailbox) => mailbox.status === "connected" && mailbox.dailySendLimit > 0);
  if (!facts.available.gmail) {
    checks.push(facts.available.emailit
      ? { id: "sender-none", group: "Sending", message: "Choose this campaign's sender: it has no Emailit sender and no Google Workspace mailbox is connected.", fix: choose }
      : { id: "sender-none", group: "Sending", message: "Connect a sender: an Emailit sender or a Google Workspace mailbox.", fix: { href: "/outreach/emailit", label: "Connect Emailit" } });
    return checks;
  }
  if (!facts.gmail.googleConnected) checks.push({ id: "google", group: "Sending", message: "This campaign sends from Google Workspace mailboxes, and the Google Workspace integration is not connected.", fix: { href: "/settings/email-connection", label: "Connect Google Workspace" } });
  if (!usable.length) checks.push({ id: "gmail-mailbox", group: "Sending", message: "Select at least one connected Google Workspace mailbox with a daily limit above 0.", fix: choose });
  return checks;
}

/** Sends a day this campaign could use with its senders to itself (shared senders make it slower). */
export function dailyCapacity(facts: SenderFacts): number {
  if (facts.provider === "emailit") return facts.emailit ? Math.min(Math.max(0, facts.emailit.dailySendLimit), EMAILIT_WORKSPACE_DAILY_LIMIT) : 0;
  return facts.gmail.selected.filter((mailbox) => mailbox.status === "connected").reduce((sum, mailbox) => sum + Math.max(0, mailbox.dailySendLimit), 0);
}

/**
 * Test mode (src/lib/outbound/testMode.ts): starting is refused while any
 * ready recipient is outside the allowlist, because the send would be
 * refused anyway and the campaign would sit active, failing every lead.
 */
export function testModeCheck(mode: TestMode, recipients: string[]): LaunchCheck | null {
  if (!mode.on) return null;
  const blocked = recipients.filter((address) => !testRecipientAllowed(address, mode)).length;
  if (!blocked) return null;
  return { id: "test-mode", group: "Environment", message: `This server is in test mode and emails only OUTBOUND_TEST_RECIPIENTS: ${blocked.toLocaleString("en-US")} ready recipient${blocked === 1 ? " is" : "s are"} outside it. Run the campaign from production, or set OUTBOUND_TEST_MODE=false where you really mean to send.` };
}

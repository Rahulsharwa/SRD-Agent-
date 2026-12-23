/**
 * Gmail send/sync via our service account's domain-wide delegation — same
 * mechanism as AgentSDR-app's src/server/email/send-mails.ts: the service
 * account impersonates a mailbox (the `subject` claim) that a Workspace
 * admin has already authorized for our client ID, so no per-mailbox OAuth
 * consent or password is needed.
 */
import { auth as googleAuth, gmail as googleGmail, type gmail_v1 } from "@googleapis/gmail";
import { trackSdkRequest } from "@/lib/api-usage/track";
import MailComposer from "nodemailer/lib/mail-composer";
import { encode } from "js-base64";
import { requirePlatformCredentials } from "@/lib/platform/credentials";
import { googleServiceAccount } from "@/lib/platform/clients";
import type { EmailAddress } from "@/lib/email/recipients";
import { parseAddressHeader } from "./addressHeader";
import { EmailSendError } from "./sendErrors";
import { assertOutboundAllowed } from "@/lib/outbound/guard.server";
import { testModeRefusal } from "@/lib/outbound/testMode";

/** Our own header on every campaign send: the outreach_emails row id, so the reconciler can find exactly that message in Sent. */
export const SEND_ID_HEADER = "X-AgentSDR-Send-Id";

async function jwtFor(subject: string, scopes: string[]) {
  const key = googleServiceAccount(await requirePlatformCredentials("google"));
  return new googleAuth.JWT({
    email: key.client_email,
    key: key.private_key,
    scopes,
    subject,
  });
}

export type MailboxConnectionTest =
  | { ok: true; profileEmail: string; historyId: string | null }
  | { ok: false; error: string };

/**
 * Verifies the service account can impersonate this mailbox by fetching its
 * Gmail profile — the cheapest read-only call that proves delegation is
 * actually authorized for this address, without sending anything.
 */
export async function testMailboxConnection(emailAddress: string): Promise<MailboxConnectionTest> {
  try {
    const auth = await jwtFor(emailAddress, ["https://www.googleapis.com/auth/gmail.readonly"]);
    const gmail = googleGmail({ version: "v1", auth });
    const profile = await trackSdkRequest("gmail", "get_profile", () => gmail.users.getProfile({ userId: "me" }));
    return {
      ok: true,
      profileEmail: profile.data.emailAddress ?? emailAddress,
      historyId: profile.data.historyId ?? null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

export type SendEmailResult = {
  id: string | null;
  messageId: string | null;
  threadId: string | null;
};

export type SendEmailParams = {
  from: string;
  to: string[];
  subject: string;
  text: string;
  html?: string;
  plainTextOnly?: boolean;
  inReplyTo?: string;
  references?: string[];
  threadId?: string;
  cc?: string[];
  bcc?: string[];
  /** Sender display name. Without it Gmail shows the address's local part —
   *  "pgarg" rather than "Pulkit Garg". */
  fromName?: string | null;
  /** Opt-out URL. Adds List-Unsubscribe headers — the signal Gmail and Outlook
   *  weight when scoring spam, and what renders their native "Unsubscribe"
   *  button next to the sender name. */
  unsubscribeUrl?: string;
  /** The outreach_emails row this send settles; written as SEND_ID_HEADER. */
  sendId?: string;
};

/**
 * Builds the RFC 2822 message submitted to Gmail's `raw` field.
 *
 * Gmail derives every recipient from the To, Cc, and Bcc MIME headers. Mail
 * Composer normally removes Bcc before serializing for SMTP transports (where
 * Bcc recipients live in the separate envelope), so retain it here: the Gmail
 * API has no separate envelope field. Gmail handles hiding Bcc recipients from
 * the delivered copies.
 */
export async function buildRawEmailMessage(params: SendEmailParams): Promise<Buffer> {
  const { from, to, subject, text, html, inReplyTo, references, cc, bcc, unsubscribeUrl, fromName, sendId } = params;

  const mail = new MailComposer({
    // RFC 5322 display name. Quoted and with embedded quotes/backslashes
    // escaped, so a name containing a comma or quote can't break the header.
    from: fromName ? `"${fromName.replace(/["\\]/g, "\\$&")}" <${from}>` : from,
    to,
    cc,
    bcc,
    subject,
    text,
    html: params.plainTextOnly ? undefined : html ?? text,
    headers: {
      ...(sendId ? { [SEND_ID_HEADER]: sendId } : {}),
      ...(inReplyTo ? { "In-Reply-To": inReplyTo } : {}),
      ...(references && references.length ? { References: references.join(" ") } : {}),
      ...(unsubscribeUrl
        ? {
            "List-Unsubscribe": `<${unsubscribeUrl}>`,
            // RFC 8058 one-click. Requires the endpoint to accept POST.
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          }
        : {}),
    },
  });

  const message = mail.compile();
  // MailComposer defaults to SMTP's behaviour of stripping Bcc from the
  // serialized message. Gmail's raw-message API instead uses that header to
  // identify Bcc recipients, so it must be retained until Gmail accepts it.
  message.keepBcc = true;

  return new Promise<Buffer>((resolve, reject) =>
    message.build((err, raw) => (err ? reject(err) : resolve(raw))),
  );
}

/**
 * Sends one email as `from`, returning Gmail's id/threadId and the RFC822
 * Message-Id (for threading later sends).
 *
 * `threadId` (if passed) is Gmail's own thread grouping — pass the prior
 * message's threadId when you want this send to land in the same Gmail
 * conversation. In-Reply-To/References headers alone are NOT reliable for
 * this on programmatic sends: verified live (2026-08-05) that Gmail can
 * assign a fresh threadId to a message with fully correct In-Reply-To/
 * References headers if it wasn't sent as part of a genuine two-party
 * reply exchange. Gmail's users.messages.send requestBody.threadId is the
 * documented, reliable way to force same-thread grouping for API sends.
 */
export async function sendEmail(params: SendEmailParams): Promise<SendEmailResult> {
  const { from, threadId } = params;
  // Nothing goes out under a recovery hold or for an organization being deleted (before any request).
  try { await assertOutboundAllowed(); } catch (error) { throw new EmailSendError("prepare", error); }
  // Test mode (src/lib/outbound/testMode.ts): a non-production server emails only allowlisted addresses.
  const refusal = testModeRefusal([...params.to, ...(params.cc ?? []), ...(params.bcc ?? [])]);
  if (refusal) throw new EmailSendError("prepare", new Error(refusal));

  // Each phase fails differently for the caller (sendErrors.ts): before the
  // send request nothing can have reached Gmail; during it, maybe.
  let encoded: string;
  try {
    const mimeMessage = await buildRawEmailMessage(params);
    encoded = encode(mimeMessage.toString()).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  } catch (err) {
    throw new EmailSendError("prepare", err);
  }

  let auth: Awaited<ReturnType<typeof jwtFor>>;
  try {
    auth = await jwtFor(from, ["https://www.googleapis.com/auth/gmail.send"]);
    // Sign in now rather than inside the send request, so a token failure
    // (DNS, delegation refused) is known to have sent nothing.
    await trackSdkRequest("gmail", "authorize", () => auth!.authorize());
  } catch (err) {
    throw new EmailSendError("auth", err);
  }
  const gmail = googleGmail({ version: "v1", auth });

  let res: { data: { id?: string | null; threadId?: string | null } };
  try {
    res = await trackSdkRequest("gmail", "send_message", () => gmail.users.messages.send({
      userId: "me",
      requestBody: { raw: encoded, ...(threadId ? { threadId } : {}) },
    }));
  } catch (err) {
    throw new EmailSendError("send", err);
  }

  // Gmail doesn't return the RFC822 Message-Id header on send; fetch it
  // right after so later replies in this thread can set In-Reply-To/References.
  // The message is out: nothing here may throw.
  await new Promise((resolve) => setTimeout(resolve, 3000));
  let messageId: string | null = null;
  try {
    const authReader = await jwtFor(from, ["https://www.googleapis.com/auth/gmail.readonly"]);
    const gmailReader = googleGmail({ version: "v1", auth: authReader });
    const meta = await trackSdkRequest("gmail", "get_message_metadata", () => gmailReader.users.messages.get({
      userId: "me",
      id: res.data.id ?? "",
      format: "metadata",
      metadataHeaders: ["Message-Id"],
    }));
    messageId = meta.data.payload?.headers?.find((h) => h.name?.toLowerCase() === "message-id")?.value ?? null;
  } catch (err) {
    console.error("[outreach/gmail] failed to fetch Message-Id after send:", err);
  }

  return { id: res.data.id ?? null, messageId, threadId: res.data.threadId ?? null };
}

export type SentMessage = {
  id: string;
  threadId: string | null;
  messageId: string | null;
  sentAt: Date | null;
};

function normalizedSubject(subject: string | null | undefined): string {
  return (subject ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Looks in `from`'s Sent folder for the campaign email an unsettled
 * outreach_emails row stands for (sendReconcile.ts). A message carrying
 * SEND_ID_HEADER matches by that id alone; one without it (sent before the
 * header existed) matches by recipient, subject and time. Throws when Gmail
 * cannot be asked; null means it was asked and the message is not there.
 */
export async function findSentMessage(
  from: string,
  search: { to: string; subject: string | null; sendId: string; after: Date; requireSendId?: boolean },
): Promise<SentMessage | null> {
  const auth = await jwtFor(from, ["https://www.googleapis.com/auth/gmail.readonly"]);
  const gmail = googleGmail({ version: "v1", auth });
  // Two minutes of slack for clock skew between this server and Gmail.
  const earliest = search.after.getTime() - 2 * 60 * 1000;
  const list = await trackSdkRequest("gmail", "list_messages", () => gmail.users.messages.list({
    userId: "me",
    q: `in:sent to:"${search.to.replace(/"/g, "")}" after:${Math.floor(earliest / 1000)}`,
    maxResults: 20,
  }));
  const wanted = normalizedSubject(search.subject);
  for (const { id } of list.data.messages ?? []) {
    if (!id) continue;
    const meta = await trackSdkRequest("gmail", "get_message", () => gmail.users.messages.get({
      userId: "me",
      id,
      format: "metadata",
      metadataHeaders: ["Subject", "Message-Id", SEND_ID_HEADER],
    }));
    const headers = meta.data.payload?.headers ?? [];
    const header = (name: string) => headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? null;
    const sentAt = meta.data.internalDate ? new Date(Number(meta.data.internalDate)) : null;
    const sendId = header(SEND_ID_HEADER);
    const matches = sendId
      ? sendId === search.sendId
      : !search.requireSendId && Boolean(wanted) && normalizedSubject(header("Subject")) === wanted && sentAt !== null && sentAt.getTime() >= earliest;
    if (matches) {
      return { id, threadId: meta.data.threadId ?? null, messageId: header("Message-Id"), sentAt };
    }
  }
  return null;
}

/** One message in a mailbox's Sent folder (the recovery run after a restore, src/lib/recovery/recover.server.ts). */
export type SentListing = SentMessage & { to: string[]; subject: string | null; sendId: string | null };

/**
 * Every message `from` sent after `after`, oldest first, with the headers the
 * recovery run needs (To, Subject, Message-Id, SEND_ID_HEADER). At most `max`;
 * `truncated` says more were there. Throws when Gmail cannot be asked.
 */
export async function listSentSince(from: string, after: Date, max = 2000): Promise<{ messages: SentListing[]; truncated: boolean }> {
  const auth = await jwtFor(from, ["https://www.googleapis.com/auth/gmail.readonly"]);
  const gmail = googleGmail({ version: "v1", auth });
  const earliest = after.getTime() - 2 * 60 * 1000;
  const ids: string[] = [];
  let pageToken: string | undefined;
  let truncated = false;
  do {
    const list = await trackSdkRequest("gmail", "list_messages", () => gmail.users.messages.list({
      userId: "me", q: `in:sent after:${Math.floor(earliest / 1000)}`, maxResults: 500, pageToken,
    }));
    for (const { id } of list.data.messages ?? []) if (id) ids.push(id);
    pageToken = list.data.nextPageToken ?? undefined;
    if (ids.length >= max) { truncated = Boolean(pageToken) || ids.length > max; break; }
  } while (pageToken);
  const messages: SentListing[] = [];
  for (const id of ids.slice(0, max)) {
    const meta = await trackSdkRequest("gmail", "get_message", () => gmail.users.messages.get({
      userId: "me", id, format: "metadata", metadataHeaders: ["To", "Subject", "Message-Id", SEND_ID_HEADER],
    }));
    const headers = meta.data.payload?.headers ?? [];
    const header = (name: string) => headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? null;
    const sentAt = meta.data.internalDate ? new Date(Number(meta.data.internalDate)) : null;
    if (sentAt && sentAt.getTime() < earliest) continue;
    const to = (header("To") ?? "").split(",").map((part) => (/<([^>]+)>/.exec(part)?.[1] ?? part).trim().toLowerCase()).filter((v) => v.includes("@"));
    messages.push({ id, threadId: meta.data.threadId ?? null, messageId: header("Message-Id"), sentAt, to, subject: header("Subject"), sendId: header(SEND_ID_HEADER) });
  }
  messages.sort((a, b) => (a.sentAt?.getTime() ?? 0) - (b.sentAt?.getTime() ?? 0));
  return { messages, truncated };
}

export type WatchResult = { ok: true; expiration: string | null; historyId: string | null } | { ok: false; error: string };

/**
 * Registers (or renews) Gmail Pub/Sub push notifications for this mailbox.
 * Expires after ~7 days per Gmail's own limit — call again periodically
 * (see /api/outreach/mailboxes/watch) to keep it alive.
 */
export async function registerWatch(emailAddress: string, topicName: string): Promise<WatchResult> {
  try {
    const auth = await jwtFor(emailAddress, ["https://www.googleapis.com/auth/gmail.readonly"]);
    const gmail = googleGmail({ version: "v1", auth });
    const res = await trackSdkRequest("gmail", "watch_mailbox", () => gmail.users.watch({
      userId: "me",
      requestBody: { topicName, labelIds: ["INBOX"] },
    }));
    return { ok: true, expiration: res.data.expiration ?? null, historyId: res.data.historyId ?? null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

export type InboundMessage = {
  gmailMessageId: string;
  threadId: string | null;
  fromEmail: string | null;
  fromName: string | null;
  /** First To address; kept for rows and readers that predate `to`. */
  toEmail: string | null;
  to: EmailAddress[];
  cc: EmailAddress[];
  replyTo: EmailAddress[];
  /** Cc addresses as plain strings; kept for compatibility with `cc`. */
  ccEmails: string[];
  subject: string | null;
  bodyText: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  internalDate: Date | null;
};

/**
 * Best-effort body from a Gmail message payload: the first text/plain part
 * with any text in it, else the first text/html part (replyBridge turns HTML
 * into text). A blank text/plain part does not count: Outlook auto-replies
 * carry an empty one ("\r\n") beside the HTML that holds the message.
 */
export function extractBodyText(payload: gmail_v1.Schema$MessagePart | undefined): string | null {
  return findPart(payload, "text/plain") ?? findPart(payload, "text/html");
}

function findPart(payload: gmail_v1.Schema$MessagePart | undefined, mimeType: string): string | null {
  if (!payload) return null;
  if (payload.mimeType === mimeType && payload.body?.data) {
    const text = Buffer.from(payload.body.data, "base64").toString("utf-8");
    if (text.trim()) return text;
  }
  for (const part of payload.parts ?? []) {
    const found = findPart(part, mimeType);
    if (found) return found;
  }
  return null;
}

/** True if a Gmail API error is a 404 from an expired/invalid history cursor (retention window passed, or the id predates the mailbox's history). */
export function isStaleHistoryCursorError(err: unknown): boolean {
  const code = (err as { code?: number | string } | null)?.code;
  const status = (err as { response?: { status?: number } } | null)?.response?.status;
  return code === 404 || code === "404" || status === 404;
}

/**
 * Fetches messages new since `startHistoryId` (Gmail History API, incremental
 * sync). Returns only messages added to INBOX (i.e. inbound mail, not our
 * own sends) along with the new history cursor to store for next time.
 * Throws on a stale cursor (see isStaleHistoryCursorError) — callers should
 * catch that and re-bootstrap from the current profile historyId.
 */
export async function fetchNewInboundMessages(
  emailAddress: string,
  startHistoryId: string,
): Promise<{ messages: InboundMessage[]; newHistoryId: string | null }> {
  const auth = await jwtFor(emailAddress, ["https://www.googleapis.com/auth/gmail.readonly"]);
  const gmail = googleGmail({ version: "v1", auth });

  const messageIds = new Set<string>();
  let newHistoryId: string | null = startHistoryId;
  let pageToken: string | undefined;

  do {
    const res = await trackSdkRequest("gmail", "list_history", () => gmail.users.history.list({
      userId: "me",
      startHistoryId,
      historyTypes: ["messageAdded"],
      labelId: "INBOX",
      pageToken,
    }));
    for (const h of res.data.history ?? []) {
      for (const added of h.messagesAdded ?? []) {
        if (added.message?.id) messageIds.add(added.message.id);
      }
    }
    if (res.data.historyId) newHistoryId = res.data.historyId;
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);

  const messages: InboundMessage[] = [];
  for (const id of messageIds) {
    // Fail the whole batch if a message cannot be fetched: returning a newer
    // history cursor with a missing message would make that loss permanent,
    // and throwing keeps the old cursor available for retry. The exception is
    // a message deleted since history listed it (404): there is nothing left
    // to fetch, and letting the 404 escape would read as an expired cursor
    // and skip every other message in the batch.
    let msg;
    try {
      msg = await trackSdkRequest("gmail", "get_message", () => gmail.users.messages.get({ userId: "me", id, format: "full" }));
    } catch (err) {
      if (isStaleHistoryCursorError(err)) {
        console.warn(`[outreach/gmail] message ${id} was deleted before it could be read; skipped`);
        continue;
      }
      throw err;
    }
    const headers = msg.data.payload?.headers ?? [];
    const header = (name: string) => headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? null;
    const from = parseAddressHeader(header("From"))[0];
    const to = parseAddressHeader(header("To"));
    const cc = parseAddressHeader(header("Cc"));

    messages.push({
      gmailMessageId: id,
      threadId: msg.data.threadId ?? null,
      fromEmail: from?.email ?? null,
      fromName: from?.name ?? null,
      toEmail: to[0]?.email ?? null,
      to,
      cc,
      replyTo: parseAddressHeader(header("Reply-To")),
      ccEmails: cc.map((a) => a.email),
      subject: header("Subject"),
      bodyText: extractBodyText(msg.data.payload ?? undefined),
      messageId: header("Message-Id"),
      inReplyTo: header("In-Reply-To"),
      internalDate: msg.data.internalDate ? new Date(Number(msg.data.internalDate)) : null,
    });
  }

  return { messages, newHistoryId };
}

/**
 * Re-reads one message's To/Cc/Reply-To headers. Used to repair rows stored
 * before inbound parsing kept every recipient (it kept only the first To).
 * Returns null when the message no longer exists in the mailbox.
 */
export async function fetchMessageRecipients(
  emailAddress: string,
  gmailMessageId: string,
): Promise<{ to: EmailAddress[]; cc: EmailAddress[]; replyTo: EmailAddress[] } | null> {
  const auth = await jwtFor(emailAddress, ["https://www.googleapis.com/auth/gmail.readonly"]);
  const gmail = googleGmail({ version: "v1", auth });
  try {
    const msg = await trackSdkRequest("gmail", "get_message", () => gmail.users.messages.get({
      userId: "me",
      id: gmailMessageId,
      format: "metadata",
      metadataHeaders: ["To", "Cc", "Reply-To"],
    }));
    const headers = msg.data.payload?.headers ?? [];
    const header = (name: string) => headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? null;
    return {
      to: parseAddressHeader(header("To")),
      cc: parseAddressHeader(header("Cc")),
      replyTo: parseAddressHeader(header("Reply-To")),
    };
  } catch (err) {
    if (isStaleHistoryCursorError(err)) return null; // 404: deleted or purged
    throw err;
  }
}

export async function readGmailOutreachReplies(from: string, threadId: string, sentMessageId: string) {
  const auth = await jwtFor(from, ["https://www.googleapis.com/auth/gmail.readonly"]);
  const client = googleGmail({ version: "v1", auth });
  const { data } = await trackSdkRequest("gmail", "get_thread", () =>
    client.users.threads.get({ userId: "me", id: threadId, format: "full" }));
  const messages = data.messages ?? [];
  const sentIndex = messages.findIndex((message) => message.id === sentMessageId);
  if (sentIndex === -1) return [];
  return messages.slice(sentIndex + 1).filter((message) => !message.labelIds?.some((label) => ["SENT", "DRAFT"].includes(label)))
    .slice(-30).map((message) => ({
      id: message.id ?? "", from: message.payload?.headers?.find((header) => header.name?.toLowerCase() === "from")?.value ?? "",
      date: message.internalDate ? new Date(Number(message.internalDate)).toISOString() : null,
      text: extractBodyText(message.payload)?.slice(0, 4000) ?? "",
    }));
}

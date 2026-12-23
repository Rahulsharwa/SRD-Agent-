import "server-only";

import { z } from "zod";
import { trackApiRequest } from "@/lib/api-usage/track";
import { ImportedLeadError } from "@/lib/imported-leads/errors";
import { emailitConnection, listEmailitConnections } from "@/lib/outreach/emailit/connections";
import { findSentMessage, readGmailOutreachReplies, sendEmail } from "@/lib/outreach/gmail";
import { getMailbox, listMailboxes } from "@/lib/outreach/mailboxes";
import { classifySendError } from "@/lib/outreach/sendErrors";
import { loadProviderConnection } from "@/lib/v2/provider-config";
import { assertOutboundAllowed } from "@/lib/outbound/guard.server";
import { testModeRefusal } from "@/lib/outbound/testMode";
import type { EmailContent, ProviderChoice } from "./content";

export type SenderOption = { provider: "emailit" | "gmail"; email: string; name: string; mailboxId?: string };
type ScopedSender = {
  email: string; name: string; choice: ProviderChoice;
  emailit?: { secret: string; values: { replyTo?: string; trackOpens?: string; trackClicks?: string } };
};
type Receipt = { id: string; messageId: string | null; threadId: string | null; status: string; createdAt: string | null; raw: object };

export async function senderOptions(): Promise<SenderOption[]> {
  const [gmail, emailit, connections] = await Promise.all([listMailboxes(), loadProviderConnection("emailit"), listEmailitConnections()]);
  const options: SenderOption[] = gmail.filter(({ status, provider }) => status === "connected" && provider === "gmail")
    .map(({ id, emailAddress, displayName }) => ({ provider: "gmail", mailboxId: id, email: emailAddress, name: displayName ?? "" }));
  for (const connection of connections) {
    if (connection.status === "connected" && connection.sendingVerified) {
      options.push({ provider: "emailit", mailboxId: connection.id, email: connection.senderEmail, name: connection.senderName });
    }
  }
  if (emailit?.values.senderEmail) options.push({ provider: "emailit", email: emailit.values.senderEmail, name: emailit.values.senderName ?? "" });
  return options;
}

export async function resolveSender(choice: ProviderChoice): Promise<ScopedSender> {
  if (choice.provider === "gmail") {
    const mailbox = await getMailbox(choice.mailboxId);
    if (mailbox?.status !== "connected" || mailbox.provider !== "gmail") throw new ImportedLeadError("Choose a connected Gmail sender.");
    return { choice, email: mailbox.emailAddress, name: mailbox.displayName ?? "" };
  }
  if (choice.mailboxId) {
    const { mailbox, config, apiKey } = await emailitConnection(choice.mailboxId)
      .catch(() => { throw new ImportedLeadError("Choose a connected Emailit sender."); });
    if (mailbox.status !== "connected" || !config.sendingVerified || !apiKey) {
      throw new ImportedLeadError("Verify the selected Emailit sender before sending.");
    }
    return { choice, email: mailbox.emailAddress, name: mailbox.displayName ?? "",
      emailit: { secret: apiKey, values: { replyTo: config.replyTo ?? undefined } } };
  }
  const emailit = await loadProviderConnection("emailit");
  if (!emailit?.values.senderEmail) throw new ImportedLeadError("Configure an Emailit sender in Email Accounts.");
  return { choice, emailit, email: emailit.values.senderEmail, name: emailit.values.senderName ?? "" };
}

export class InitialSendFailure extends Error {
  constructor(readonly uncertain: boolean) { super("Initial outreach delivery request failed."); }
}

const emailitResponse = z.looseObject({
  id: z.string().min(1).max(250), message_id: z.string().max(1000).nullish(),
  status: z.string().min(1).max(80), created_at: z.string().max(80).nullish(),
});

async function emailitRequest(secret: string, path: string, action: string, body?: object, sendId?: string) {
  let response: Response;
  try {
    response = await trackApiRequest("emailit", action, () => fetch(`https://api.emailit.com/v2/emails${path}`, {
      method: body ? "POST" : "GET", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${secret}`, Accept: "application/json", "Content-Type": "application/json",
        ...(sendId ? { "Idempotency-Key": sendId } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }));
  } catch { throw new InitialSendFailure(true); }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new InitialSendFailure(response.status >= 500 || [408, 409].includes(response.status));
  }
  const data = emailitResponse.safeParse(await response.json().catch(() => null));
  if (!data.success) throw new InitialSendFailure(true);
  return data.data;
}

export async function dispatchEmail(sender: ScopedSender, to: string, content: EmailContent, postOptOut: string, sendId: string): Promise<Receipt> {
  if (sender.emailit) {
    // Gmail's sendEmail checks these itself; this path calls Emailit directly, so it checks them here, before any request.
    await assertOutboundAllowed().catch((error: unknown) => { throw new ImportedLeadError(error instanceof Error ? error.message : "Sending is paused.", 409); });
    const refusal = testModeRefusal([to]);
    if (refusal) throw new ImportedLeadError(refusal, 409);
    const { values, secret } = sender.emailit;
    const escapedName = sender.name.replace(/["\\]/g, "\\$&").replace(/[\r\n]/g, " ");
    const raw = await emailitRequest(secret, "", "send_initial_email", {
      from: escapedName ? `"${escapedName}" <${sender.email}>` : sender.email,
      to: [to], subject: content.subject, text: content.Body_Text, html: content.Body_HTML,
      ...(values.replyTo ? { reply_to: values.replyTo } : {}),
      tracking: { loads: values.trackOpens === "true", clicks: values.trackClicks === "true" },
      headers: { "List-Unsubscribe": `<${postOptOut}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
      meta: { agentsdr_initial_outreach_id: sendId },
    }, sendId);
    return { id: raw.id, messageId: raw.message_id ?? null, threadId: null, status: raw.status, createdAt: raw.created_at ?? null, raw };
  }

  let raw: Awaited<ReturnType<typeof sendEmail>>;
  try {
    raw = await sendEmail({
      from: sender.email, fromName: sender.name, to: [to], subject: content.subject, text: content.Body_Text,
      html: sender.choice.format === "html" ? content.Body_HTML : undefined,
      plainTextOnly: sender.choice.format === "text", unsubscribeUrl: postOptOut, sendId,
    });
  } catch (error) { throw new InitialSendFailure(classifySendError(error).kind === "uncertain"); }
  if (!raw.id) throw new InitialSendFailure(true);
  return { ...raw, id: raw.id, status: "accepted", createdAt: new Date().toISOString(), raw };
}

export async function lookupEmailit(id: string, choice: ProviderChoice) {
  const connection = (await resolveSender(choice)).emailit;
  if (!connection) throw new ImportedLeadError("The Emailit connection is unavailable.");
  const found = await emailitRequest(connection.secret, "/" + encodeURIComponent(id), "read_delivery_status")
    .catch(() => { throw new ImportedLeadError("Emailit could not refresh delivery status."); });
  if (found.id !== id) throw new ImportedLeadError("Emailit returned an unexpected message.");
  return found;
}

export async function lookupGmail(sender: string, data: { to: string; subject: string; id: string; after: Date }) {
  return findSentMessage(sender, { to: data.to, subject: data.subject, sendId: data.id, after: data.after, requireSendId: true })
    .catch(() => { throw new ImportedLeadError("Gmail could not check its Sent folder."); });
}

export async function gmailReplies(choice: ProviderChoice, sender: string, threadId: string, sentId: string) {
  const active = await resolveSender(choice);
  if (active.email !== sender) throw new ImportedLeadError("The Gmail sender changed.");
  return readGmailOutreachReplies(sender, threadId, sentId)
    .catch(() => { throw new ImportedLeadError("Gmail could not load replies for this thread."); });
}

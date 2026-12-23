import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { trackApiRequest } from "@/lib/api-usage/track";
import { EmailSendError } from "../sendErrors";
import type { SendEmailParams } from "../gmail";
import { assertOutboundAllowed } from "@/lib/outbound/guard.server";
import { testModeRefusal } from "@/lib/outbound/testMode";

export class EmailitError extends Error {
  constructor(readonly status: number, message = `Emailit returned HTTP ${status}.`) { super(message); }
}

export async function readBoundedBody(response: Request | Response, maximum: number) {
  if (Number(response.headers.get("content-length")) > maximum) throw new EmailitError(413, "Emailit payload exceeds the supported size.");
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maximum) throw new EmailitError(413, "Emailit payload exceeds the supported size.");
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } finally { await reader.cancel().catch(() => undefined); }
}

export async function emailitRequest(key: string, path: string, body?: unknown, idempotencyKey?: string) {
  const result = await trackApiRequest("emailit", body ? "campaign_write" : "campaign_read", () => fetch(`https://api.emailit.com/v2/${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}),
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(12_000), redirect: "error", cache: "no-store",
  }));
  if (!result.ok) {
    await result.body?.cancel().catch(() => undefined);
    throw new EmailitError(result.status);
  }
  return result;
}

export async function emailitJson<T>(key: string, path: string, validator: z.ZodType<T>, body?: unknown, idempotencyKey?: string) {
  const response = await emailitRequest(key, path, body, idempotencyKey);
  const raw = await readBoundedBody(response, 12 * 1024 * 1024);
  let decoded: unknown;
  try { decoded = JSON.parse(raw.toString("utf8")); }
  catch { throw new EmailitError(502, "Emailit returned an unusable response."); }
  const checked = validator.safeParse(decoded);
  if (!checked.success) {
    const fields = checked.error.issues.slice(0, 5).map((issue) => issue.path.join(".") || "response");
    throw new EmailitError(502, `Emailit returned an unexpected response. Missing or invalid fields: ${fields.join(", ")}.`);
  }
  return checked.data;
}

export function verifyEmailitSignature(headers: Headers, raw: Uint8Array, secret: string, now = Date.now()) {
  const timestamp = headers.get("X-Emailit-Timestamp") ?? "";
  const signature = headers.get("X-Emailit-Signature") ?? "";
  if (!/^\d{10}$/.test(timestamp) || !/^[a-f0-9]{64}$/i.test(signature) || Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  return timingSafeEqual(Buffer.from(signature, "hex"), createHmac("sha256", secret).update(timestamp + ".").update(raw).digest());
}

export const providerEmailId = z.string().regex(/^em_[\w-]{1,240}$/);
const rfcId = /^<[^<>\s\x00-\x1f]+>$/;
export const validRfcMessageId = (value: string | null | undefined) => value && value.length <= 500 && rfcId.test(value) ? value : null;

const sentResult = z.object({ id: providerEmailId, message_id: z.string().nullish(), status: z.string() });
export async function sendEmailit(key: string, input: SendEmailParams & { replyTo: string }) {
  try { await assertOutboundAllowed(); } catch (error) { throw new EmailSendError("prepare", error); }
  if (!input.sendId || input.to.length !== 1 || input.cc?.length || input.bcc?.length) {
    throw new EmailSendError("prepare", new Error("Emailit campaigns require exactly one permitted recipient."));
  }
  // Test mode (src/lib/outbound/testMode.ts): a non-production server emails only allowlisted addresses.
  const refusal = testModeRefusal(input.to);
  if (refusal) throw new EmailSendError("prepare", new Error(refusal));
  const name = input.fromName?.replace(/[\r\n]/g, " ").replace(/["\\]/g, "\\$&");
  const reply = validRfcMessageId(input.inReplyTo);
  const refs = (input.references ?? []).map(validRfcMessageId).filter(Boolean).slice(-30);
  let result: z.infer<typeof sentResult>;
  try {
    result = await emailitJson(key, "emails", sentResult, {
      from: name ? `"${name}" <${input.from}>` : input.from,
      to: input.to, reply_to: input.replyTo, subject: input.subject, text: input.text, ...(input.html ? { html: input.html } : {}),
      meta: { agentsdr_campaign_send_id: input.sendId },
      headers: { ...(reply ? { "In-Reply-To": reply } : {}), ...(refs.length ? { References: refs.join(" ") } : {}),
        ...(input.unsubscribeUrl ? { "List-Unsubscribe": `<${input.unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : {}) },
    }, input.sendId);
  } catch (cause) {
    if (cause instanceof EmailitError && cause.status >= 400 && cause.status < 500 && ![408, 409, 425].includes(cause.status)) {
      throw new EmailSendError(cause.status === 401 || cause.status === 403 || cause.status === 402 ? "auth" : "send", cause);
    }
    throw new EmailSendError("send", new Error("Emailit did not confirm acceptance. Reconcile the send before retrying."));
  }
  return { id: result.id, messageId: validRfcMessageId(result.message_id), threadId: null, providerStatus: result.status };
}

export const emailList = z.object({ data: z.array(z.object({ id: providerEmailId, meta: z.record(z.string(), z.unknown()).nullish(),
  created_at: z.string().optional(), status: z.string().optional(), to: z.union([z.string(), z.array(z.string())]).optional() })) });

export const incomingEmail = z.object({
  id: providerEmailId, type: z.literal("inbound").optional(), status: z.literal("received").optional(),
  from: z.string(), to: z.union([z.string(), z.array(z.string())]), message_id: z.string().nullish(), subject: z.string().nullish(),
  created_at: z.string(), headers: z.record(z.string(), z.string()).nullish(),
  body: z.object({ text: z.string().nullish(), html: z.string().nullish() }).nullish(),
  attachments: z.array(z.object({ filename: z.string().nullish(), content_type: z.string().nullish(), size: z.number().int().nonnegative() })).nullish(),
});
export const webhookEvents = z.array(z.object({
  event_id: z.string().min(1).max(250), type: z.string().max(100),
  object: z.record(z.string(), z.unknown()).optional(),
  data: z.object({ object: z.record(z.string(), z.unknown()).optional() }).optional(),
})).max(100);

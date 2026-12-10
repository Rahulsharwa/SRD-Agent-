import { createHmac, timingSafeEqual } from "node:crypto";
import type { ZernioPost } from "./zernio";

/**
 * Zernio webhooks (docs.zernio.com, "Webhooks"): POST, JSON body,
 * `X-Zernio-Event` names the event, `X-Zernio-Signature` is the lowercase
 * hex HMAC-SHA256 of the raw body with the endpoint's secret, the event id is
 * `id` (also `X-Zernio-Event-Id`). Answer 2xx within 5 s; deliveries can
 * repeat, so dedupe on the id. Pure apart from node:crypto.
 */

export const POST_EVENTS = [
  "post.scheduled", "post.published", "post.partial", "post.failed", "post.cancelled",
  "post.platform.published", "post.platform.failed",
] as const;
export const ACCOUNT_EVENTS = ["account.connected", "account.disconnected"] as const;
export const HANDLED_EVENTS: readonly string[] = [...POST_EVENTS, ...ACCOUNT_EVENTS];

/** Constant-time check of X-Zernio-Signature against the raw body. No secret, no pass. */
export function verifySignature(rawBody: string, signature: string | null, secret: string | null | undefined): boolean {
  if (!secret || !signature) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const given = signature.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(given)) return false;
  return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(given, "hex"));
}

export function signBody(rawBody: string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

export type ParsedEvent = {
  id: string;
  event: string;
  post: (ZernioPost & { id?: string }) | null;
  /** account.* events: the Zernio account id. */
  accountId: string | null;
};

export function parseEvent(body: unknown, headerEventId?: string | null, headerEvent?: string | null): ParsedEvent | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id : headerEventId ?? null;
  const event = typeof record.event === "string" ? record.event : headerEvent ?? null;
  if (!id || !event || id.length > 200 || event.length > 100) return null;
  const post = record.post && typeof record.post === "object" ? (record.post as ParsedEvent["post"]) : null;
  const account = record.account && typeof record.account === "object" ? (record.account as Record<string, unknown>) : null;
  const accountId = typeof account?.accountId === "string" ? account.accountId : typeof account?.id === "string" ? account.id : null;
  return { id, event, post, accountId };
}

/** The Zernio post id an event refers to. */
export function eventPostId(event: ParsedEvent): string | null {
  return event.post?._id ?? event.post?.id ?? null;
}

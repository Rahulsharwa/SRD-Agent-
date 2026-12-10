import { composeText } from "./mapping";
import { PLATFORMS, type DispatchStatus, type MediaItem, type SocialPlatform } from "./contract";
import type { CreatePostBody, ZernioPost, ZernioPostPlatform } from "./zernio";

/**
 * The publishing rules, pure: what a dispatch sends to Zernio, how a
 * response or error changes it, and when it may be retried.
 *
 * Duplicate-post safety rests on three things, in this order:
 * 1. A dispatch is claimed (scheduled → publishing) by one conditional UPDATE
 *    before any call, so two workers never send the same dispatch.
 * 2. Every create carries the dispatch's own Idempotency-Key. Zernio replays
 *    the original post for the same key within 24 h instead of creating a
 *    second one, so a retry after a lost response is safe in that window.
 * 3. Once Zernio has given us a post id, we never create again: a failed
 *    post is retried with POST /v1/posts/{id}/retry, which re-runs only its
 *    failed platform.
 * An attempt whose outcome is unknown (timeout, 5xx) and that is older than
 * the idempotency window is NOT retried automatically or by the Retry
 * button: someone has to check the account first (retryBlockedReason).
 */

export type DispatchSnapshot = {
  platform: SocialPlatform;
  title: string;
  caption: string;
  hashtags: string;
  cta: string;
  media: MediaItem[];
};

export const AUTO_RETRY_LIMIT = 3;
/** Zernio keeps an Idempotency-Key for 24 h; stay inside it with an hour to spare. */
export const IDEMPOTENCY_WINDOW_MS = 23 * 60 * 60 * 1000;
/** A dispatch stuck in publishing longer than this is settled as uncertain. */
export const PUBLISH_LEASE_MS = 5 * 60 * 1000;

export function retryDelayMs(attempt: number, retryAfterSeconds?: number | null): number {
  const backoff = Math.min(2 * 60 * 60 * 1000, 5 * 60 * 1000 * 2 ** Math.max(0, attempt - 1));
  return Math.max(backoff, (retryAfterSeconds ?? 0) * 1000);
}

/** Problems that stop this snapshot from being published; empty when it can go. */
export function publishProblems(snapshot: DispatchSnapshot): string[] {
  const info = PLATFORMS[snapshot.platform];
  const problems: string[] = [];
  if (info.publishUnavailable) problems.push(info.publishUnavailable);
  if (!snapshot.caption.trim() && !snapshot.media.length) problems.push("There is nothing to publish: no caption and no media.");
  if (info.media === "video" && !snapshot.media.some((m) => m.type === "video")) problems.push(`${info.label} needs a video.`);
  if (info.media === "image-or-video" && !snapshot.media.length) problems.push(`${info.label} needs an image or a video.`);
  if (snapshot.platform === "instagram" && snapshot.media.length > 10) problems.push("Instagram carousels hold at most 10 items.");
  return problems;
}

/** Soft warnings for the preview (the platform may still accept it). */
export function publishWarnings(snapshot: DispatchSnapshot): string[] {
  const info = PLATFORMS[snapshot.platform];
  const length = composeText(snapshot).length;
  return info.textLimit && length > info.textLimit ? [`${length} characters; ${info.label} allows ${info.textLimit}.`] : [];
}

/** POST /v1/posts body for one dispatch: one platform, one account, published now. */
export function buildCreatePost(snapshot: DispatchSnapshot, zernioAccountId: string): CreatePostBody {
  const platformSpecificData = snapshot.platform === "youtube" && snapshot.title
    ? { title: snapshot.title.slice(0, 100), visibility: "public" }
    : undefined;
  return {
    content: composeText(snapshot),
    ...(snapshot.media.length ? { mediaItems: snapshot.media.map(({ type, url }) => ({ type, url })) } : {}),
    platforms: [{ platform: snapshot.platform, accountId: zernioAccountId, ...(platformSpecificData ? { platformSpecificData } : {}) }],
    publishNow: true,
  };
}

function entryAccountId(entry: ZernioPostPlatform): string | null {
  if (typeof entry.accountId === "string") return entry.accountId;
  return entry.accountId?._id ?? null;
}

/** Our platform's entry in a Zernio post (matched by account, then platform). */
export function platformEntry(post: ZernioPost | null | undefined, platform: SocialPlatform, zernioAccountId: string): ZernioPostPlatform | null {
  const entries = post?.platforms ?? [];
  return entries.find((entry) => entryAccountId(entry) === zernioAccountId)
    ?? entries.find((entry) => entry.platform === platform)
    ?? null;
}

export type PublishOutcome =
  | { kind: "published"; zernioPostId: string; platformPostId: string | null; postUrl: string | null; publishedAt: string | null }
  | { kind: "failed"; zernioPostId: string | null; error: string; category: string | null }
  | { kind: "pending"; zernioPostId: string };

/**
 * Reads a Zernio post (from create, get, retry or a webhook) into our
 * outcome. "pending": Zernio has it and is still working — a webhook or the
 * reconciliation poll finishes it.
 */
export function outcomeFromPost(post: ZernioPost | null | undefined, platform: SocialPlatform, zernioAccountId: string): PublishOutcome | null {
  const zernioPostId = post?._id ?? post?.id ?? null;
  if (!zernioPostId) return null;
  const entry = platformEntry(post, platform, zernioAccountId);
  const status = entry?.status ?? post?.status;
  if (status === "published") {
    return {
      kind: "published", zernioPostId,
      platformPostId: entry?.platformPostId ?? null,
      postUrl: entry?.platformPostUrl ?? null,
      publishedAt: entry?.publishedAt ?? post?.publishedAt ?? null,
    };
  }
  if (status === "failed" || status === "cancelled" || (!entry && post?.status === "partial")) {
    return { kind: "failed", zernioPostId, error: entry?.errorMessage ?? `Zernio reported the post ${status ?? "failed"}.`, category: entry?.errorCategory ?? null };
  }
  return { kind: "pending", zernioPostId };
}

export type RetryState = {
  status: DispatchStatus;
  zernioPostId: string | null;
  /** When the first create attempt with the current idempotency key was made. */
  firstAttemptAt: Date | null;
  /** The last failure was a definitive refusal: nothing was created. */
  lastFailureDefinitive: boolean;
  retryCount: number;
};

/** Whether the Retry button may run, and why not. */
export function retryEligibility(state: RetryState, now: Date): { ok: true } | { ok: false; reason: string } {
  if (state.status !== "failed") return { ok: false, reason: "Only failed dispatches can be retried." };
  if (state.zernioPostId) return { ok: true }; // Zernio's own retry: re-runs only the failed platform.
  if (state.lastFailureDefinitive) return { ok: true }; // Zernio refused it: nothing exists to duplicate.
  if (state.firstAttemptAt && now.getTime() - state.firstAttemptAt.getTime() < IDEMPOTENCY_WINDOW_MS) return { ok: true };
  return {
    ok: false,
    reason: "The last attempt's outcome is unknown and Zernio's 24-hour duplicate protection has expired. Check the account in Zernio; if nothing was posted, cancel this dispatch and approve again.",
  };
}

/** Whether a failure should be retried automatically by the publisher. */
export function autoRetryable(state: RetryState & { definitiveCategory?: string | null }, now: Date): boolean {
  if (state.retryCount >= AUTO_RETRY_LIMIT) return false;
  if (state.lastFailureDefinitive && !state.zernioPostId) return false; // a 4xx refusal will refuse again
  if (state.zernioPostId) {
    // A platform failure: only the transient categories are worth repeating.
    return ["platform_error", "platform_rate_limit", "system_error", "quota_exhausted"].includes(state.definitiveCategory ?? "");
  }
  return retryEligibility(state, now).ok;
}

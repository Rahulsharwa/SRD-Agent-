/**
 * Social Media: the shapes the API, the UI and the engine share. Client-safe
 * and import-free, like src/lib/calls/contract.ts.
 *
 * Product flow: n8n writes social content to a Baserow table (one row per
 * content item, one caption/hashtags/CTA/media set per platform). AgentSDR
 * reads it, takes it through approval, schedules one dispatch per
 * (content item, platform, account), publishes through Zernio and stores
 * analytics snapshots. Baserow stays the source of content; PostgreSQL holds
 * the execution state (src/lib/social/schema.ts). docs/social-media.md is the
 * written design.
 */

/** Zernio's platform identifiers (GET /v1/connect/{platform}, POST /v1/posts platforms[].platform). */
export const SOCIAL_PLATFORMS = [
  "instagram",
  "tiktok",
  "facebook",
  "youtube",
  "linkedin",
  "twitter",
  "threads",
  "googlebusiness",
  "pinterest",
] as const;
export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];

export function isSocialPlatform(value: unknown): value is SocialPlatform {
  return typeof value === "string" && (SOCIAL_PLATFORMS as readonly string[]).includes(value);
}

export const METRICS = ["likes", "comments", "views", "reach", "impressions", "shares", "saves", "clicks"] as const;
export type Metric = (typeof METRICS)[number];

export type PlatformInfo = {
  label: string;
  /** Brand-mark name (the Remix icon is chosen in src/components/social/kit.tsx). */
  icon: string;
  /** Brand colour for the preview header. */
  color: string;
  /**
   * Per-post metrics Zernio's Analytics API returns for this platform
   * (docs.zernio.com, "Analytics" per-platform table, read 10 Dec 2026).
   * Everything else is shown as "not available", never as 0.
   */
  metrics: readonly Metric[];
  /** Caveats from the same table, shown beside the numbers. */
  metricNotes?: string;
  /** What a post on this platform must carry; checked before publishing. */
  media: "optional" | "image-or-video" | "video";
  /** Soft text limit for the preview warning (not enforced by us). */
  textLimit?: number;
  /**
   * Set when AgentSDR cannot publish to this platform yet even though Zernio
   * can, and why. Shown as "unavailable" instead of pretending to work.
   */
  publishUnavailable?: string;
};

export const PLATFORMS: Record<SocialPlatform, PlatformInfo> = {
  instagram: { label: "Instagram", icon: "instagram", color: "#E4405F", metrics: ["impressions", "reach", "likes", "comments", "shares", "saves", "views"], media: "image-or-video", textLimit: 2200 },
  tiktok: {
    label: "TikTok", icon: "tiktok", color: "#000000", metrics: ["likes", "comments", "shares", "views"], metricNotes: "Saves and reach only for TikTok Business app connections.", media: "video", textLimit: 2200,
    publishUnavailable: "TikTok requires the creator's own privacy choice and consent per post (Zernio tiktokSettings); AgentSDR does not collect them yet.",
  },
  facebook: { label: "Facebook", icon: "facebook", color: "#0866FF", metrics: ["impressions", "likes", "comments", "shares", "clicks", "views"], media: "optional" },
  youtube: {
    label: "YouTube", icon: "youtube", color: "#FF0000", metrics: ["likes", "comments", "shares", "views"], metricNotes: "Shares arrive from YouTube's daily Analytics API, 2–3 days late.", media: "video",
  },
  linkedin: { label: "LinkedIn", icon: "linkedin", color: "#0A66C2", metrics: ["impressions", "reach", "likes", "comments", "shares", "saves", "clicks", "views"], metricNotes: "Saves: personal accounts only. Clicks: organization pages only. Views: video posts only.", media: "optional", textLimit: 3000 },
  twitter: { label: "X", icon: "x", color: "#000000", metrics: ["impressions", "likes", "comments", "shares", "clicks", "views"], metricNotes: "Views count video/GIF media only; text and image posts report 0.", media: "optional", textLimit: 280 },
  threads: { label: "Threads", icon: "threads", color: "#000000", metrics: ["impressions", "likes", "comments", "shares", "views"], media: "optional", textLimit: 500 },
  googlebusiness: { label: "Google Business Profile", icon: "google", color: "#4285F4", metrics: [], metricNotes: "Google deprecated per-post metrics; Zernio returns none for Business Profile posts.", media: "optional", textLimit: 1500 },
  pinterest: {
    label: "Pinterest", icon: "pinterest", color: "#BD081C", metrics: ["impressions", "saves", "clicks"], media: "image-or-video",
    publishUnavailable: "Pinterest pins need a board; board selection is not built yet.",
  },
};

export function metricAvailable(platform: SocialPlatform, metric: Metric): boolean {
  return PLATFORMS[platform].metrics.includes(metric);
}

/** Dispatch statuses, as requested (and mirrored to Baserow with these labels). */
export const DISPATCH_STATUSES = ["waiting_approval", "scheduled", "publishing", "published", "failed", "cancelled"] as const;
export type DispatchStatus = (typeof DISPATCH_STATUSES)[number];
export const DISPATCH_STATUS_LABEL: Record<DispatchStatus, string> = {
  waiting_approval: "Waiting Approval",
  scheduled: "Scheduled",
  publishing: "Publishing",
  published: "Published",
  failed: "Failed",
  cancelled: "Cancelled",
};

export const REVIEW_STATUSES = ["waiting_approval", "approved", "changes_requested", "rejected"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
export const REVIEW_STATUS_LABEL: Record<ReviewStatus, string> = {
  waiting_approval: "Waiting Approval",
  approved: "Approved",
  changes_requested: "Changes Requested",
  rejected: "Rejected",
};

export type ReviewAction = "approve" | "request_changes" | "reject";

/** The post text for one platform: caption, then CTA, then hashtags, each block separated by a blank line. */
export function composeText(content: Pick<PlatformContent, "caption" | "cta" | "hashtags">): string {
  return [content.caption, content.cta, content.hashtags].map((part) => part.trim()).filter(Boolean).join("\n\n");
}

/** One platform's version of a content item, read from Baserow. */
export type PlatformContent = {
  platform: SocialPlatform;
  caption: string;
  hashtags: string;
  cta: string;
  media: MediaItem[];
};

export type MediaItem = { url: string; name: string; type: "image" | "video" };

/** One Baserow row, mapped. */
export type SocialContentItem = {
  /** Baserow row id: the stable record id everything else joins on. */
  recordId: number;
  assetId: string;
  title: string;
  campaign: string;
  /** Platforms this row has content for (or the mapped target-platform field says). */
  targets: SocialPlatform[];
  variants: PlatformContent[];
  /** Hash of everything publishable on the row; approval is bound to it. */
  revision: string;
};

export type SocialAccountView = {
  id: string;
  platform: SocialPlatform;
  zernioAccountId: string;
  username: string | null;
  displayName: string | null;
  status: "active" | "needs_reconnect" | "error" | "disconnected" | "unknown";
  isDefault: boolean;
  lastCheckedAt: string | null;
  lastCheckMessage: string | null;
};

export type DispatchView = {
  id: string;
  recordId: number;
  assetId: string;
  platform: SocialPlatform;
  accountId: string;
  accountLabel: string;
  zernioAccountId: string;
  status: DispatchStatus;
  scheduledFor: string | null;
  approvedAt: string | null;
  zernioPostId: string | null;
  platformPostId: string | null;
  postUrl: string | null;
  publishedAt: string | null;
  lastError: string | null;
  retryCount: number;
  lastAttemptAt: string | null;
  canRetry: boolean;
  retryBlockedReason: string | null;
};

export type ReviewView = {
  status: ReviewStatus;
  feedback: string | null;
  reviewerName: string | null;
  reviewedAt: string | null;
  /** True when the content changed after approval and the approval was withdrawn. */
  invalidated: boolean;
  contentUpdatedAt: string | null;
};

export type PostView = SocialContentItem & {
  review: ReviewView;
  dispatches: DispatchView[];
};

export type ScheduleSettings = {
  timeZone: string;
  /** Daily posting slots, "HH:MM" local to timeZone, sorted. */
  slots: string[];
  /** Publish scheduled dispatches automatically at their slot. Off by default: an admin turns it on. */
  autoPost: boolean;
};

export const DEFAULT_SCHEDULE: ScheduleSettings = { timeZone: "Asia/Kolkata", slots: ["10:00", "18:00"], autoPost: false };

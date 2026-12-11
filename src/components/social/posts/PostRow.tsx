"use client";

import { useId, useState } from "react";
import { RiArrowDownSLine, RiImageLine } from "@remixicon/react";
import { Callout } from "@/components/settings/SettingsKit";
import { DISPATCH_STATUS_LABEL, PLATFORMS, type DispatchStatus, type PostView, type SocialAccountView, type SocialPlatform } from "@/lib/social/contract";
import { cn } from "@/utils/cn";
import { PlatformIcon, ReviewStatusPill, when } from "../kit";
import { DispatchList } from "./DispatchList";
import { PostPreview } from "./PostPreview";
import { ReviewPanel } from "./ReviewPanel";

const SUMMARY_ORDER: DispatchStatus[] = ["failed", "publishing", "scheduled", "waiting_approval", "published"];
const SUMMARY_TONE: Partial<Record<DispatchStatus, string>> = { failed: "text-error-base", published: "text-success-base" };

/** "1 failed · 2 scheduled": the dispatches that matter, worst first; cancelled ones are left out. */
function dispatchSummary(post: PostView) {
  const counts = new Map<DispatchStatus, number>();
  for (const d of post.dispatches) counts.set(d.status, (counts.get(d.status) ?? 0) + 1);
  return SUMMARY_ORDER.filter((s) => counts.get(s)).map((s) => ({ status: s, text: `${counts.get(s)} ${DISPATCH_STATUS_LABEL[s].toLowerCase()}` }));
}

function thumbnail(post: PostView) {
  for (const v of post.variants) {
    const image = v.media.find((m) => m.type === "image");
    if (image) return image;
  }
  return null;
}

/**
 * One post: a compact summary row that opens into the preview, the review
 * and its publishing. Collapsed rows keep a long table scannable.
 */
export function PostRow({ post, accounts, timeZone, writesEnabled, defaultOpen, onChange, onReload }: {
  post: PostView; accounts: SocialAccountView[]; timeZone: string; writesEnabled: boolean; defaultOpen: boolean;
  onChange: (post: PostView) => void; onReload: () => Promise<void>;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [tab, setTab] = useState<SocialPlatform | undefined>(post.variants[0]?.platform);
  const variant = post.variants.find((v) => v.platform === tab) ?? post.variants[0];
  const panelId = useId();
  const thumb = thumbnail(post);
  const summary = dispatchSummary(post);
  const needsAttention = post.review.invalidated || summary.some((s) => s.status === "failed");

  return (
    <li className={cn("rounded-xl bg-bg-white-0 ring-1 ring-inset transition-shadow", open ? "shadow-regular-xs ring-stroke-sub-300" : "ring-stroke-soft-200")}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left hover:bg-bg-weak-50/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-base sm:gap-4 sm:px-4"
      >
        <span className="flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-bg-weak-50 ring-1 ring-inset ring-stroke-soft-200">
          {thumb ? (
            // eslint-disable-next-line @next/next/no-img-element -- Baserow file URLs on any host
            <img src={thumb.url} alt="" loading="lazy" className="size-full object-contain" />
          ) : (
            <RiImageLine aria-hidden className="size-5 text-text-soft-400" />
          )}
        </span>

        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex items-center gap-2">
            <span className="truncate text-label-md text-text-strong-950">{post.title || "Untitled"}</span>
            {needsAttention && <span aria-label="Needs attention" title="Needs attention" className="size-1.5 shrink-0 rounded-full bg-error-base" />}
          </span>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-paragraph-xs text-text-sub-600">
            <span className="inline-flex items-center gap-1" aria-label={`Platforms: ${post.targets.map((p) => PLATFORMS[p].label).join(", ")}`}>
              {post.targets.map((p) => <PlatformIcon key={p} platform={p} className="size-3.5" />)}
            </span>
            {post.campaign && <span className="truncate">{post.campaign}</span>}
            <span className="text-text-soft-400">#{post.recordId}</span>
            {summary.length > 0 && (
              <span className="hidden sm:inline">
                {summary.map((s, i) => (
                  <span key={s.status} className={SUMMARY_TONE[s.status]}>{i > 0 && <span className="text-text-soft-400"> · </span>}{s.text}</span>
                ))}
              </span>
            )}
          </span>
        </span>

        <ReviewStatusPill status={post.review.status} />
        <RiArrowDownSLine aria-hidden className={cn("size-5 shrink-0 text-text-soft-400 transition-transform duration-200", open && "rotate-180")} />
      </button>

      {open && (
        <div id={panelId} className="flex flex-col gap-5 border-t border-stroke-soft-200 px-3 pb-4 pt-4 sm:px-4">
          {post.review.invalidated && (
            <Callout tone="warning">
              The content changed after it was approved ({when(post.review.contentUpdatedAt)}). The approval was withdrawn and its slots released; review it again.
            </Callout>
          )}
          {post.review.feedback && (
            <p className="rounded-lg bg-bg-weak-50 px-3 py-2 text-paragraph-sm text-text-sub-600">
              <span className="text-label-sm text-text-strong-950">Feedback</span>
              {post.review.reviewerName && ` from ${post.review.reviewerName}`}{post.review.reviewedAt && `, ${when(post.review.reviewedAt)}`}: {post.review.feedback}
            </p>
          )}

          <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
            <div className="flex min-w-0 flex-col gap-3">
              {post.variants.length === 0 ? (
                <p className="text-paragraph-sm text-text-sub-600">No platform content mapped on this row.</p>
              ) : (
                <>
                  {post.variants.length > 1 && (
                    <div role="tablist" aria-label="Platform preview" className="flex flex-wrap gap-1">
                      {post.variants.map((v) => {
                        const active = v.platform === variant?.platform;
                        return (
                          <button
                            key={v.platform}
                            type="button"
                            role="tab"
                            aria-selected={active}
                            onClick={() => setTab(v.platform)}
                            className={cn(
                              "inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-label-xs transition-colors",
                              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-base",
                              active ? "bg-bg-weak-50 text-text-strong-950 ring-1 ring-inset ring-stroke-sub-300" : "text-text-sub-600 hover:bg-bg-weak-50",
                            )}
                          >
                            <PlatformIcon platform={v.platform} className="size-3.5" />
                            {PLATFORMS[v.platform].label}
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {variant && <PostPreview content={variant} title={post.title} />}
                </>
              )}
              <p className="text-paragraph-xs text-text-soft-400">Asset {post.assetId || "—"} · Record #{post.recordId}</p>
            </div>
            <ReviewPanel post={post} accounts={accounts} writesEnabled={writesEnabled} onChange={onChange} />
          </div>

          {post.dispatches.length > 0 && <DispatchList dispatches={post.dispatches} accounts={accounts} timeZone={timeZone} onReload={onReload} />}
        </div>
      )}
    </li>
  );
}

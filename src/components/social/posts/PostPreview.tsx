"use client";

import { composeText, PLATFORMS, type PlatformContent } from "@/lib/social/contract";
import { cn } from "@/utils/cn";
import { PlatformIcon } from "../kit";

/** How the post reads on one platform: media, then the composed text, then only the problems worth acting on. */
export function PostPreview({ content, title }: { content: PlatformContent; title: string }) {
  const info = PLATFORMS[content.platform];
  const text = composeText(content);
  const over = info.textLimit ? text.length > info.textLimit : false;
  const needsMedia = info.media !== "optional" && content.media.length === 0;

  return (
    <div className="flex flex-col gap-2">
      <div className="overflow-hidden rounded-xl bg-bg-white-0 ring-1 ring-inset ring-stroke-soft-200">
        {content.media.length > 0 && (
          // Every image and video is shown whole at its own aspect ratio (a
          // 4:5 portrait stays 4:5): contained, never cropped or stretched,
          // and with no letterbox around a single item.
          <div className={cn("grid gap-px bg-stroke-soft-200", content.media.length > 1 && "grid-cols-2")}>
            {content.media.slice(0, 4).map((m) => {
              const single = content.media.length === 1;
              const fit = single
                ? "mx-auto block h-auto max-h-[36rem] w-auto max-w-full object-contain"
                : "aspect-square w-full bg-bg-weak-50 object-contain";
              return m.type === "video" ? (
                <div key={m.url} className="bg-bg-white-0"><video src={m.url} controls preload="metadata" className={fit} /></div>
              ) : (
                <div key={m.url} className="bg-bg-white-0">
                  {/* eslint-disable-next-line @next/next/no-img-element -- Baserow file URLs on any host */}
                  <img src={m.url} alt={m.name || title} loading="lazy" className={fit} />
                </div>
              );
            })}
          </div>
        )}
        <p className="whitespace-pre-wrap break-words px-4 py-3 text-paragraph-sm text-text-strong-950">
          {text || <span className="text-text-soft-400">No text for {info.label}.</span>}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-paragraph-xs text-text-soft-400">
        <span className="inline-flex items-center gap-1"><PlatformIcon platform={content.platform} className="size-3.5" />{info.label}</span>
        <span className={cn("tabular-nums", over && "text-warning-dark")}>
          {text.length}{info.textLimit ? ` / ${info.textLimit}` : ""} characters
        </span>
        {content.media.length > 0 && <span>{content.media.length} media</span>}
      </div>
      {needsMedia && <p className="text-paragraph-xs text-warning-dark">{info.label} needs {info.media === "video" ? "a video" : "an image or video"}; this will not publish without one.</p>}
      {info.publishUnavailable && <p className="text-paragraph-xs text-warning-dark">Publishing unavailable: {info.publishUnavailable}</p>}
    </div>
  );
}

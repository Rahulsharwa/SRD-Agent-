"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { RiArrowRightSLine, RiExternalLinkLine, RiShareLine } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import { EmptyState } from "@/components/page/EmptyState";
import { Skeleton } from "@/components/page/Skeletons";
import type { SocialEngagementSummary } from "@/lib/social/engagementSummary";
import { Frame, FrameHeader, FramePanel } from "../kit/Frame";
import { KpiCell, KpiStrip } from "../kit/KpiStrip";
import { formatCompact } from "../theme";

/**
 * Social media engagement on the overview: totals for every post AgentSDR
 * published (each post's latest Zernio snapshot, so not limited to the
 * date range), engagement per platform and the best posts. The full report
 * is /analytics/social.
 */
export function SocialEngagementCard({ className }: { className?: string }) {
  const [data, setData] = useState<SocialEngagementSummary | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    // A stale answer is ignored rather than aborted: aborting surfaces as a
    // runtime AbortError in the dev overlay (effects run twice in dev).
    let stale = false;
    fetch("/api/social/analytics")
      .then(async (response) => {
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(typeof body?.error === "string" ? body.error : "Could not load social engagement.");
        if (!stale) setData(body as SocialEngagementSummary);
      })
      .catch((cause: unknown) => {
        if (!stale) setError(cause instanceof Error ? cause.message : "Could not load social engagement.");
      });
    return () => { stale = true; };
  }, [attempt]);

  const metric = (value: number | null | undefined) => (value === null || value === undefined ? "—" : formatCompact(value));
  const maxEngagement = Math.max(...(data?.platforms.map((p) => p.engagement) ?? []), 1);

  return (
    <Frame className={className}>
      <FrameHeader
        title="Social media engagement"
        description={data?.lastRefreshedAt
          ? `Every published post, latest totals · updated ${new Date(data.lastRefreshedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`
          : "Every published post, latest totals."}
        actions={
          <Button.Root asChild variant="neutral" mode="ghost" size="xsmall">
            <Link href="/analytics/social">Open social analytics <Button.Icon as={RiArrowRightSLine} /></Link>
          </Button.Root>
        }
      />
      {error ? (
        <FramePanel>
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 text-paragraph-sm text-text-sub-600">
            <span>{error}</span>
            <Button.Root variant="neutral" mode="stroke" size="xsmall" onClick={() => { setError(""); setAttempt((n) => n + 1); }}>Try again</Button.Root>
          </div>
        </FramePanel>
      ) : !data ? (
        <FramePanel className="grid gap-3 sm:grid-cols-4" aria-busy="true">
          {Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-16" />)}
        </FramePanel>
      ) : data.posts === 0 ? (
        <FramePanel>
          <EmptyState
            compact
            icon={RiShareLine}
            title="No social engagement yet"
            description={data.publishedWithoutSnapshot
              ? `${data.publishedWithoutSnapshot} published ${data.publishedWithoutSnapshot === 1 ? "post is" : "posts are"} waiting for their first metrics from Zernio.`
              : "Likes, comments, shares and views appear here once a post is published."}
            action={<Button.Root asChild variant="neutral" mode="stroke" size="xsmall"><Link href="/social/posts">Go to Posts</Link></Button.Root>}
          />
        </FramePanel>
      ) : (
        <div className="flex flex-col gap-1">
          <KpiStrip columns={5}>
            <KpiCell label="Engagement" value={formatCompact(data.engagement)} context={`across ${data.posts} ${data.posts === 1 ? "post" : "posts"}`} hint="Likes, comments, shares and saves, as each platform reports them." />
            <KpiCell label="Impressions" value={metric(data.totals.impressions)} context={`Reach ${metric(data.totals.reach)}`} />
            <KpiCell label="Views" value={metric(data.totals.views)} />
            <KpiCell label="Likes" value={metric(data.totals.likes)} context={`${metric(data.totals.comments)} comments`} />
            <KpiCell label="Shares" value={metric(data.totals.shares)} context={`${metric(data.totals.clicks)} clicks`} />
          </KpiStrip>
          <FramePanel className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <div>
              <h3 className="text-label-sm text-text-strong-950">By platform</h3>
              <ul className="mt-3 space-y-3">
                {data.platforms.map((p) => (
                  <li key={p.platform} className="grid grid-cols-[8rem_1fr_auto] items-center gap-3 text-paragraph-sm">
                    <span className="truncate text-text-strong-950">{p.label}</span>
                    <span aria-hidden="true" className="h-1.5 rounded-full bg-bg-weak-50">
                      <span className="block h-full rounded-full" style={{ width: `${(p.engagement / maxEngagement) * 100}%`, backgroundColor: p.color }} />
                    </span>
                    <span className="tabular-nums text-text-sub-600">{formatCompact(p.engagement)} · {p.posts} {p.posts === 1 ? "post" : "posts"}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div>
              <h3 className="text-label-sm text-text-strong-950">Top posts</h3>
              {data.top.length ? (
                <ol className="mt-3 divide-y divide-stroke-soft-200">
                  {data.top.map((post, index) => (
                    <li key={`${post.platform}-${index}`} className="flex items-center gap-3 py-2 text-paragraph-sm first:pt-0">
                      <span className="w-4 tabular-nums text-text-soft-400">{index + 1}</span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-text-strong-950">{post.title || "Untitled post"}</span>
                        <span className="block text-paragraph-xs text-text-sub-600">{post.label}</span>
                      </span>
                      <span className="tabular-nums text-text-strong-950">{formatCompact(post.engagement)}</span>
                      {post.postUrl && (
                        <a href={post.postUrl} target="_blank" rel="noreferrer" aria-label={`Open the post on ${post.label}`} className="relative rounded text-text-soft-400 after:absolute after:-inset-1.5 after:content-[''] hover:text-text-strong-950">
                          <RiExternalLinkLine className="size-4" aria-hidden="true" />
                        </a>
                      )}
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="mt-3 text-paragraph-sm text-text-sub-600">No likes, comments, shares or saves yet.</p>
              )}
            </div>
          </FramePanel>
        </div>
      )}
    </Frame>
  );
}

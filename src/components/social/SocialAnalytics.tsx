"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { RiExternalLinkLine, RiRefreshLine } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { Callout } from "@/components/settings/SettingsKit";
import { METRICS, PLATFORMS, type Metric } from "@/lib/social/contract";
import type { SocialAnalyticsOverview } from "@/lib/social/analytics.server";
import { PlatformLabel, socialApi, when } from "./kit";

const METRIC_LABEL: Record<Metric, string> = {
  likes: "Likes", comments: "Comments", views: "Views", reach: "Reach",
  impressions: "Impressions", shares: "Shares", saves: "Saves", clicks: "Clicks",
};
const number = new Intl.NumberFormat();

function Value({ value }: { value: number | null }) {
  return value === null
    ? <span className="text-text-soft-400" title="This platform does not report this metric">n/a</span>
    : <span className="tabular-nums text-text-strong-950">{number.format(value)}</span>;
}

/** /analytics/social: per-platform totals and per-post metrics from the stored snapshots. */
export function SocialAnalytics({ data, canRefresh }: { data: SocialAnalyticsOverview; canRefresh: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function refresh() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const r = await socialApi<{ stored: number; failed: number }>("analytics/refresh", { body: {} });
      setNotice(`Refreshed ${r.stored} post${r.stored === 1 ? "" : "s"}${r.failed ? `; ${r.failed} could not be read` : ""}.`);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not refresh.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-paragraph-sm text-text-sub-600">
          Last refreshed <span className="text-text-strong-950">{when(data.lastRefreshedAt, "never")}</span>.
          {" "}Snapshots are taken every 6 hours for posts published in the last 90 days.
          {data.publishedWithoutSnapshot > 0 && ` ${data.publishedWithoutSnapshot} published post(s) have no snapshot yet.`}
        </p>
        {canRefresh && (
          <Button.Root variant="neutral" mode="stroke" size="small" disabled={busy} onClick={() => void refresh()}>
            <Button.Icon as={RiRefreshLine} />
            {busy ? "Refreshing…" : "Refresh now"}
          </Button.Root>
        )}
      </div>
      {error && <Callout tone="error">{error}</Callout>}
      {notice && <Callout tone="success">{notice}</Callout>}
      {data.titlesFrom === "snapshot" && data.rows.length > 0 && (
        <Callout tone="info">Baserow did not answer, so titles are the ones approved, not the table&apos;s current ones.</Callout>
      )}

      {data.rows.length === 0 ? (
        <p className="rounded-xl p-6 text-center text-paragraph-sm text-text-sub-600 ring-1 ring-inset ring-stroke-soft-200">
          No analytics yet. Metrics appear here after posts are published and their first snapshot is taken.
        </p>
      ) : (
        <>
          <Frame>
            <FrameHeader title="By platform" description="Sums of each post's latest snapshot. “n/a” means the platform does not report that metric through Zernio." />
            <FramePanel className="overflow-x-auto">
              <table className="w-full min-w-[720px] text-left text-paragraph-xs">
                <thead className="text-text-sub-600">
                  <tr>
                    <th className="py-1.5 pr-3 font-medium">Platform</th>
                    <th className="py-1.5 pr-3 text-right font-medium">Posts</th>
                    {METRICS.map((m) => <th key={m} className="py-1.5 pr-3 text-right font-medium">{METRIC_LABEL[m]}</th>)}
                  </tr>
                </thead>
                <tbody className="divide-y divide-stroke-soft-200">
                  {data.platforms.map((p) => (
                    <tr key={p.platform}>
                      <td className="py-2 pr-3">
                        <PlatformLabel platform={p.platform} className="text-text-strong-950" />
                        {p.notes && <p className="mt-0.5 max-w-xs text-text-soft-400">{p.notes}</p>}
                      </td>
                      <td className="py-2 pr-3 text-right tabular-nums">{p.posts}</td>
                      {METRICS.map((m) => <td key={m} className="py-2 pr-3 text-right"><Value value={p.totals[m]} /></td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </FramePanel>
          </Frame>

          <Frame>
            <FrameHeader title="Posts" description="Latest snapshot per published post, joined to its Baserow content row by record ID." />
            <FramePanel className="overflow-x-auto">
              <table className="w-full min-w-[960px] text-left text-paragraph-xs">
                <thead className="text-text-sub-600">
                  <tr>
                    <th className="py-1.5 pr-3 font-medium">Post</th>
                    <th className="py-1.5 pr-3 font-medium">Account</th>
                    {METRICS.map((m) => <th key={m} className="py-1.5 pr-3 text-right font-medium">{METRIC_LABEL[m]}</th>)}
                    <th className="py-1.5 font-medium">Snapshot</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stroke-soft-200 align-top">
                  {data.rows.map((r) => (
                    <tr key={r.dispatchId}>
                      <td className="max-w-[240px] py-2 pr-3">
                        <span className="block truncate text-label-xs text-text-strong-950">{r.title || "Untitled"}</span>
                        <span className="text-text-soft-400">Record #{r.recordId}{r.assetId && ` · Asset ${r.assetId}`} · {when(r.publishedAt)}</span>
                        {r.postUrl && (
                          <a href={r.postUrl} target="_blank" rel="noreferrer noopener" className="relative mt-0.5 flex w-fit items-center gap-1 text-primary-base after:absolute after:-inset-y-1 after:inset-x-0 after:content-[''] hover:underline">
                            View <RiExternalLinkLine className="size-3" aria-hidden />
                          </a>
                        )}
                      </td>
                      <td className="py-2 pr-3">
                        <PlatformLabel platform={r.platform} className="text-text-strong-950" />
                        <span className="block text-text-sub-600">{r.accountLabel}</span>
                      </td>
                      {METRICS.map((m) => <td key={m} className="py-2 pr-3 text-right"><Value value={r.metrics[m]} /></td>)}
                      <td className="py-2 text-text-sub-600">
                        {when(r.fetchedAt)}
                        {r.unavailable.length > 0 && r.unavailable.length < METRICS.length && (
                          <span className="block text-text-soft-400">{PLATFORMS[r.platform].label} has no {r.unavailable.map((m) => METRIC_LABEL[m].toLowerCase()).join(", ")}</span>
                        )}
                        {r.unavailable.length === METRICS.length && <span className="block text-text-soft-400">No metrics from this platform</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </FramePanel>
          </Frame>
        </>
      )}
    </div>
  );
}

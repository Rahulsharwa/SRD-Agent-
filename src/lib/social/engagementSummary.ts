import { METRICS, PLATFORMS, type Metric, type SocialPlatform } from "./contract";

/**
 * The compact social picture the Analytics overview shows: totals across
 * every published post (latest snapshot each), engagement per platform and
 * the best posts. Pure, so the client card and the route share one shape.
 * Engagement = likes + comments + shares + saves, counting only what each
 * platform reports.
 */

export type SummaryPost = {
  title: string;
  platform: SocialPlatform;
  postUrl: string | null;
  publishedAt: string | null;
  metrics: Record<Metric, number | null>;
};

export type SocialEngagementSummary = {
  posts: number;
  publishedWithoutSnapshot: number;
  lastRefreshedAt: string | null;
  engagement: number;
  totals: Record<Metric, number | null>;
  platforms: { platform: SocialPlatform; label: string; color: string; posts: number; engagement: number }[];
  top: { title: string; platform: SocialPlatform; label: string; postUrl: string | null; publishedAt: string | null; engagement: number }[];
};

const ENGAGEMENT: Metric[] = ["likes", "comments", "shares", "saves"];

export const engagementOf = (metrics: Record<Metric, number | null>) =>
  ENGAGEMENT.reduce((sum, metric) => sum + (metrics[metric] ?? 0), 0);

export function summarizeSocialEngagement(
  rows: SummaryPost[],
  extra: { publishedWithoutSnapshot: number; lastRefreshedAt: string | null },
  topCount = 3,
): SocialEngagementSummary {
  const totals = Object.fromEntries(METRICS.map((metric) => {
    const values = rows.map((r) => r.metrics[metric]).filter((v): v is number => typeof v === "number");
    return [metric, values.length ? values.reduce((a, b) => a + b, 0) : null];
  })) as Record<Metric, number | null>;

  const byPlatform = new Map<SocialPlatform, { posts: number; engagement: number }>();
  for (const row of rows) {
    const entry = byPlatform.get(row.platform) ?? { posts: 0, engagement: 0 };
    entry.posts += 1;
    entry.engagement += engagementOf(row.metrics);
    byPlatform.set(row.platform, entry);
  }

  return {
    posts: rows.length,
    publishedWithoutSnapshot: extra.publishedWithoutSnapshot,
    lastRefreshedAt: extra.lastRefreshedAt,
    engagement: rows.reduce((sum, row) => sum + engagementOf(row.metrics), 0),
    totals,
    platforms: [...byPlatform]
      .map(([platform, v]) => ({ platform, label: PLATFORMS[platform].label, color: PLATFORMS[platform].color, ...v }))
      .sort((a, b) => b.engagement - a.engagement),
    top: rows
      .map((row) => ({ title: row.title, platform: row.platform, label: PLATFORMS[row.platform].label, postUrl: row.postUrl, publishedAt: row.publishedAt, engagement: engagementOf(row.metrics) }))
      .filter((row) => row.engagement > 0)
      .sort((a, b) => b.engagement - a.engagement)
      .slice(0, topCount),
  };
}

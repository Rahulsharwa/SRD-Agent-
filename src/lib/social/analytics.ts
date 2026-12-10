import { METRICS, metricAvailable, type Metric, type SocialPlatform } from "./contract";

/**
 * Turns a GET /v1/analytics?postId=… response into a snapshot row. Pure.
 *
 * A metric is a number only when Zernio documents it for the platform AND
 * the response carries it. A metric the platform does not offer is listed in
 * `unavailable` and stored as null — never as 0 — so the page can say
 * "not available on Google Business Profile" instead of showing a zero.
 * A documented metric the response left out is null too (not yet synced).
 */

export type AnalyticsSnapshot = {
  metrics: Record<Metric, number | null>;
  unavailable: Metric[];
  platformPostUrl: string | null;
  /** Zernio's own last sync time for the numbers, when it gives one. */
  providerSyncedAt: string | null;
};

type Entry = Record<string, unknown>;

function asRecord(value: unknown): Entry | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Entry) : null;
}

/** The entry for `postId` in either a { posts: [...] } list or a single-post body. */
export function analyticsEntry(raw: unknown, postId: string): Entry | null {
  const body = asRecord(raw);
  if (!body) return null;
  const posts = Array.isArray(body.posts) ? body.posts.map(asRecord).filter((p): p is Entry => Boolean(p)) : null;
  if (posts) {
    return posts.find((p) => p._id === postId || p.latePostId === postId || p.postId === postId) ?? (posts.length === 1 ? posts[0] : null);
  }
  const post = asRecord(body.post);
  return post ?? body;
}

export function normalizeAnalytics(platform: SocialPlatform, raw: unknown, postId: string): AnalyticsSnapshot {
  const entry = analyticsEntry(raw, postId);
  const numbers = asRecord(entry?.analytics) ?? asRecord(entry?.metrics) ?? {};
  const metrics = {} as Record<Metric, number | null>;
  const unavailable: Metric[] = [];
  for (const metric of METRICS) {
    if (!metricAvailable(platform, metric)) {
      metrics[metric] = null;
      unavailable.push(metric);
      continue;
    }
    const value = numbers[metric];
    metrics[metric] = typeof value === "number" && Number.isFinite(value) ? value : null;
  }
  const overview = asRecord(asRecord(raw)?.overview);
  return {
    metrics,
    unavailable,
    platformPostUrl: typeof entry?.platformPostUrl === "string" ? entry.platformPostUrl : null,
    providerSyncedAt: typeof overview?.lastSync === "string" ? overview.lastSync : typeof entry?.lastUpdated === "string" ? entry.lastUpdated : null,
  };
}

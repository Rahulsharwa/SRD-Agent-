import "server-only";

import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { inOrg } from "@/lib/tenancy/scope";
import { METRICS, PLATFORMS, type Metric, type SocialPlatform } from "./contract";
import { mapRow } from "./mapping";
import { socialAccounts, socialAnalyticsSnapshots, socialDispatches } from "./schema";
import { baserowClient, loadSocialSettings } from "./settings.server";

/**
 * The /analytics/social read model: the latest snapshot per published
 * dispatch (PostgreSQL), joined to the Baserow content row by record id for
 * its current title. A metric the platform does not report stays null —
 * totals count only posts where it is available, and say how many.
 */

export type AnalyticsPostRow = {
  dispatchId: string;
  recordId: number;
  assetId: string;
  title: string;
  platform: SocialPlatform;
  accountLabel: string;
  zernioAccountId: string;
  zernioPostId: string;
  platformPostId: string | null;
  postUrl: string | null;
  publishedAt: string | null;
  metrics: Record<Metric, number | null>;
  unavailable: Metric[];
  fetchedAt: string;
  providerSyncedAt: string | null;
};

export type PlatformTotals = {
  platform: SocialPlatform;
  posts: number;
  /** null: the platform does not report this metric (shown as "not available", not 0). */
  totals: Record<Metric, number | null>;
  notes?: string;
};

export type SocialAnalyticsOverview = {
  rows: AnalyticsPostRow[];
  platforms: PlatformTotals[];
  lastRefreshedAt: string | null;
  publishedWithoutSnapshot: number;
  /** Titles come from Baserow when it answers; otherwise from the approved snapshot. */
  titlesFrom: "baserow" | "snapshot";
};

export async function socialAnalyticsOverview(options: { titles?: boolean } = {}): Promise<SocialAnalyticsOverview> {
  // Latest snapshot per dispatch.
  const latest = await db
    .selectDistinctOn([socialAnalyticsSnapshots.dispatchId], {
      snapshot: socialAnalyticsSnapshots,
      dispatch: {
        assetId: socialDispatches.assetId, postUrl: socialDispatches.postUrl, publishedAt: socialDispatches.publishedAt,
        tableId: socialDispatches.tableId, snapshot: socialDispatches.snapshot,
      },
      account: { displayName: socialAccounts.displayName, username: socialAccounts.username, zernioAccountId: socialAccounts.zernioAccountId },
    })
    .from(socialAnalyticsSnapshots)
    .innerJoin(socialDispatches, eq(socialDispatches.id, socialAnalyticsSnapshots.dispatchId))
    .innerJoin(socialAccounts, eq(socialAccounts.id, socialAnalyticsSnapshots.socialAccountId))
    .where(inOrg(socialAnalyticsSnapshots))
    .orderBy(socialAnalyticsSnapshots.dispatchId, desc(socialAnalyticsSnapshots.fetchedAt))
    .limit(1000);

  const [{ missing }] = await db
    .select({ missing: sql<number>`count(*)::int` })
    .from(socialDispatches)
    .where(and(
      inOrg(socialDispatches), eq(socialDispatches.status, "published"),
      sql`NOT EXISTS (SELECT 1 FROM social_analytics_snapshots s WHERE s.dispatch_id = ${socialDispatches.id})`,
    ));

  // The Analytics overview skips Baserow: approved titles are enough there.
  const titles = options.titles === false ? null : await currentTitles();
  const rows: AnalyticsPostRow[] = latest.map(({ snapshot, dispatch, account }) => ({
    dispatchId: snapshot.dispatchId,
    recordId: snapshot.recordId,
    assetId: dispatch.assetId,
    title: titles?.get(snapshot.recordId) ?? dispatch.snapshot.title,
    platform: snapshot.platform,
    accountLabel: account.displayName || account.username || account.zernioAccountId,
    zernioAccountId: account.zernioAccountId,
    zernioPostId: snapshot.zernioPostId,
    platformPostId: snapshot.platformPostId,
    postUrl: dispatch.postUrl,
    publishedAt: dispatch.publishedAt?.toISOString() ?? null,
    metrics: snapshot.metrics,
    unavailable: snapshot.unavailable,
    fetchedAt: snapshot.fetchedAt.toISOString(),
    providerSyncedAt: snapshot.providerSyncedAt?.toISOString() ?? null,
  })).sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""));

  const byPlatform = new Map<SocialPlatform, AnalyticsPostRow[]>();
  for (const row of rows) byPlatform.set(row.platform, [...(byPlatform.get(row.platform) ?? []), row]);
  const platforms: PlatformTotals[] = [...byPlatform].map(([platform, list]) => ({
    platform,
    posts: list.length,
    notes: PLATFORMS[platform].metricNotes,
    totals: Object.fromEntries(METRICS.map((metric) => {
      const values = list.map((r) => r.metrics[metric]).filter((v): v is number => typeof v === "number");
      return [metric, values.length ? values.reduce((a, b) => a + b, 0) : null];
    })) as Record<Metric, number | null>,
  }));

  return {
    rows,
    platforms,
    lastRefreshedAt: rows.reduce<string | null>((max, r) => (!max || r.fetchedAt > max ? r.fetchedAt : max), null),
    publishedWithoutSnapshot: missing,
    titlesFrom: titles ? "baserow" : "snapshot",
  };
}

async function currentTitles(): Promise<Map<number, string> | null> {
  try {
    const [client, settings] = await Promise.all([baserowClient(), loadSocialSettings()]);
    if (!client || !settings.tableId) return null;
    const rows = await client.allRows(settings.tableId, 1000);
    return new Map(rows.map((row) => {
      const item = mapRow(row, settings.mapping);
      return [item.recordId, item.title];
    }));
  } catch {
    return null; // Baserow down: the approved snapshot's title stands in.
  }
}

import type { NextRequest } from "next/server";
import { socialRoute } from "@/lib/social/http";
import { socialAnalyticsOverview } from "@/lib/social/analytics.server";
import { summarizeSocialEngagement } from "@/lib/social/engagementSummary";

// GET /api/social/analytics?summary=1 — the compact engagement summary for the Analytics overview.
export async function GET(request: NextRequest) {
  return socialRoute(request, {}, async () => {
    const overview = await socialAnalyticsOverview({ titles: false });
    return summarizeSocialEngagement(overview.rows, {
      publishedWithoutSnapshot: overview.publishedWithoutSnapshot,
      lastRefreshedAt: overview.lastRefreshedAt,
    });
  });
}

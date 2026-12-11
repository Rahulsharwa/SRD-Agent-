import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { summarizeSocialEngagement, type SummaryPost } from "./engagementSummary";

const metrics = (m: Partial<SummaryPost["metrics"]>): SummaryPost["metrics"] => ({
  likes: null, comments: null, views: null, reach: null, impressions: null, shares: null, saves: null, clicks: null, ...m,
});

describe("summarizeSocialEngagement", () => {
  const rows: SummaryPost[] = [
    { title: "A", platform: "linkedin", postUrl: null, publishedAt: null, metrics: metrics({ likes: 3, comments: 1, impressions: 100 }) },
    { title: "B", platform: "instagram", postUrl: null, publishedAt: null, metrics: metrics({ likes: 10, saves: 2, shares: 1 }) },
    { title: "C", platform: "linkedin", postUrl: null, publishedAt: null, metrics: metrics({ impressions: 5 }) },
  ];
  const summary = summarizeSocialEngagement(rows, { publishedWithoutSnapshot: 1, lastRefreshedAt: null });

  it("counts engagement as likes, comments, shares and saves", () => {
    assert.equal(summary.engagement, 17);
    assert.equal(summary.posts, 3);
  });

  it("keeps a metric no post reports as null, not 0", () => {
    assert.equal(summary.totals.views, null);
    assert.equal(summary.totals.impressions, 105);
  });

  it("orders platforms and top posts by engagement and drops posts with none", () => {
    assert.deepEqual(summary.platforms.map((p) => [p.platform, p.posts, p.engagement]), [["instagram", 1, 13], ["linkedin", 2, 4]]);
    assert.deepEqual(summary.top.map((p) => p.title), ["B", "A"]);
  });
});

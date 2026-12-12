import { describe, expect, test } from "bun:test";
import { REVIEW_FIELDS, SOCIAL_ASSET_FIELDS, socialAssetRow, videoFile } from "../../../tests/fixtures/social/socialAssets";
import { normalizeAnalytics } from "./analytics";
import {
  composeText, contentRevision, DEFAULT_DISPATCH_FIELDS, DEFAULT_MAPPING, dispatchRowPatch, mapRow, mediaFrom,
  parsePlatforms, publishRollup, reviewRowPatch, validateMapping,
} from "./mapping";
import {
  AUTO_RETRY_LIMIT, autoRetryable, buildCreatePost, IDEMPOTENCY_WINDOW_MS, outcomeFromPost, publishProblems, retryEligibility,
} from "./publishing";
import { maskSecret, redact, safeMessage } from "./redact";
import { formatSlot, nextFreeSlot, parseSchedule, slotsOnDay } from "./schedule";
import { parseEvent, signBody, verifySignature } from "./webhook";
import { zernioClient, ZernioError, type FetchLike } from "./zernio";

describe("reading the uploaded Social_Assets table", () => {
  const item = mapRow(socialAssetRow(10), DEFAULT_MAPPING);

  test("each platform gets its own caption, hashtags, CTA and media", () => {
    expect(item.recordId).toBe(10);
    expect(item.assetId).toBe("10");
    expect(item.title).toBe("Readiness checklist 10");
    expect(item.campaign).toBe("Q1 launch");
    expect(item.targets).toEqual(["instagram", "linkedin", "twitter", "googlebusiness"]);
    const insta = item.variants.find((v) => v.platform === "instagram")!;
    expect(insta.caption).toContain("Instagram caption 10");
    expect(insta.hashtags).toBe("#AgenticAI #Upskilling");
    expect(insta.cta).toBe("Save this for your next planning meeting.");
    expect(insta.media).toEqual([{ url: "https://baserow-media.example.com/user_files/insta_10.png", name: "insta_10.png", type: "image" }]);
    const x = item.variants.find((v) => v.platform === "twitter")!;
    expect(x.caption).toContain("X caption 10");
    expect(x.media[0].url).toContain("x_10.png");
    const linkedin = item.variants.find((v) => v.platform === "linkedin")!;
    expect(linkedin.cta).toBe("Share your approach in the comments."); // "LinkedIn CPT" is the CTA column
  });

  test("a platform with an empty caption is not targeted", () => {
    const row = mapRow(socialAssetRow(11, { "GBP caption": "" }), DEFAULT_MAPPING);
    expect(row.targets).not.toContain("googlebusiness");
    expect(row.variants.map((v) => v.platform)).not.toContain("googlebusiness");
  });

  test("published text is caption, CTA, hashtags", () => {
    expect(composeText({ caption: "Hello", cta: "Click", hashtags: "#a #b" })).toBe("Hello\n\nClick\n\n#a #b");
    expect(composeText({ caption: "Hello", cta: "", hashtags: "" })).toBe("Hello");
  });

  test("media: file fields, URL text, videos, and unknown types left out", () => {
    expect(mediaFrom([videoFile("clip")])[0].type).toBe("video");
    expect(mediaFrom("https://cdn.example.com/a.jpg, https://cdn.example.com/b.mp4").map((m) => m.type)).toEqual(["image", "video"]);
    expect(mediaFrom([{ url: "https://cdn.example.com/blob", visible_name: "blob" }])).toEqual([]);
    expect(mediaFrom([{ url: "http://insecure.example.com/a.png", visible_name: "a.png" }])).toEqual([]);
  });

  test("platform names", () => {
    expect(parsePlatforms("Insta, LinkedIn; X\nGBP, nonsense")).toEqual(["instagram", "linkedin", "twitter", "googlebusiness"]);
  });
});

describe("content revision: approval is bound to exactly what was reviewed", () => {
  const base = mapRow(socialAssetRow(20), DEFAULT_MAPPING);
  const changed = (overrides: Record<string, unknown>) => mapRow(socialAssetRow(20, overrides), DEFAULT_MAPPING).revision;

  test("stable for the same content", () => {
    expect(mapRow(socialAssetRow(20), DEFAULT_MAPPING).revision).toBe(base.revision);
  });
  test.each([
    ["a caption", { "Insta Caption": "Edited caption" }],
    ["hashtags", { "LinkedIn hashtag": "#Different" }],
    ["a CTA", { "X CTA": "New ask" }],
    ["media", { "GBP image file": [videoFile("new")] }],
    ["the target platforms (a caption emptied)", { "X caption": "" }],
  ])("changes when %s changes", (_what, overrides) => {
    expect(changed(overrides)).not.toBe(base.revision);
  });
  test("labels that are not published do not invalidate", () => {
    expect(changed({ "Content Title": "Renamed", "Insta Image Prompt": "different prompt", Version: "2" })).toBe(base.revision);
  });
  test("order-independent", () => {
    expect(contentRevision({ targets: ["linkedin", "instagram"], variants: [...base.variants].reverse() })).toBe(
      contentRevision({ targets: ["instagram", "linkedin"], variants: base.variants }),
    );
  });
});

describe("mapping validation before writes", () => {
  test("the uploaded table reads fine but cannot be written until the review fields exist", () => {
    const check = validateMapping(DEFAULT_MAPPING, SOCIAL_ASSET_FIELDS);
    expect(check.ok).toBe(true);
    expect(check.writable).toBe(false);
    expect(check.problems.map((p) => p.field)).toEqual(expect.arrayContaining(["Approval Status", "Approval Feedback", "Approved By", "Approved At", "Content Updated At"]));
  });
  test("with the review fields added, writes are enabled", () => {
    const check = validateMapping(DEFAULT_MAPPING, [...SOCIAL_ASSET_FIELDS, ...REVIEW_FIELDS]);
    expect(check.problems).toEqual([]);
    expect(check.writable).toBe(true);
  });
  test("a review field may not point at a content column", () => {
    const mapping = { ...DEFAULT_MAPPING, review: { ...DEFAULT_MAPPING.review, feedback: "Insta Caption" } };
    const check = validateMapping(mapping, [...SOCIAL_ASSET_FIELDS, ...REVIEW_FIELDS]);
    expect(check.writable).toBe(false);
  });
  test("read-only and wrong-typed fields are refused", () => {
    const mapping = { ...DEFAULT_MAPPING, review: { ...DEFAULT_MAPPING.review, reviewer: "Asset ID" } };
    expect(validateMapping(mapping, [...SOCIAL_ASSET_FIELDS, ...REVIEW_FIELDS]).writable).toBe(false);
  });
  test("a single-select status needs every option", () => {
    const fields = [...SOCIAL_ASSET_FIELDS, ...REVIEW_FIELDS.map((f) => (f.name === "Approval Status" ? { ...f, select_options: [{ id: 1, value: "Approved" }] } : f))];
    const check = validateMapping(DEFAULT_MAPPING, fields);
    expect(check.problems.some((p) => p.problem.includes("Waiting Approval"))).toBe(true);
  });
  test("a missing content field stops reading", () => {
    const mapping = { ...DEFAULT_MAPPING, platforms: { ...DEFAULT_MAPPING.platforms, twitter: { caption: "Tweet text" } } };
    expect(validateMapping(mapping, SOCIAL_ASSET_FIELDS).ok).toBe(false);
  });
});

describe("approval written to the mapped fields", () => {
  const fields = [...SOCIAL_ASSET_FIELDS, ...REVIEW_FIELDS];
  test("approve: label as the select option id, approver, ISO time", () => {
    const patch = reviewRowPatch(DEFAULT_MAPPING, fields, {
      status: "approved", feedback: "Looks good", reviewer: "Asha Rao", reviewedAt: "2026-12-10T05:30:00.000Z", contentUpdatedAt: null,
    });
    expect(patch).toEqual({
      "Approval Status": 9001,
      "Approval Feedback": "Looks good",
      "Approved By": "Asha Rao",
      "Approved At": "2026-12-10T05:30:00.000Z",
      "Content Updated At": null,
    });
    // Never a content column.
    expect(Object.keys(patch).some((name) => /caption|hashtag|cta|cpt|file/i.test(name))).toBe(false);
  });
  test("request changes keeps the feedback", () => {
    const patch = reviewRowPatch(DEFAULT_MAPPING, fields, { status: "changes_requested", feedback: "Shorter caption please" });
    expect(patch).toEqual({ "Approval Status": 9002, "Approval Feedback": "Shorter caption please" });
  });
  test("dispatch mirror rows", () => {
    const dispatchFields = Object.values(DEFAULT_DISPATCH_FIELDS).map((name, i) => ({ id: i, name, type: name.endsWith(" At") || name === "Scheduled For" ? "date" : name === "Retry Count" ? "number" : "text", date_include_time: true }));
    const patch = dispatchRowPatch({ tableId: 5, fields: DEFAULT_DISPATCH_FIELDS }, dispatchFields, {
      dispatchId: "d1", assetId: "10", recordId: 10, platform: "linkedin", accountId: "acc_1", approvedAt: "2026-12-10T05:30:00.000Z",
      scheduledFor: "2026-12-10T12:30:00.000Z", status: "scheduled", zernioPostId: null, platformPostId: null, publishedAt: null,
      postUrl: null, lastError: null, retryCount: 0, lastAttemptAt: null,
    });
    expect(patch["Dispatch ID"]).toBe("d1");
    expect(patch["Publish Status"]).toBe("Scheduled");
    expect(patch["Retry Count"]).toBe(0);
    expect(patch["Content Record ID"]).toBe("10");
  });
  test("roll-up", () => {
    expect(publishRollup(["published", "scheduled", "published"])).toBe("Scheduled 1 · Published 2");
  });
});

describe("posting slots in the configured timezone", () => {
  const ist = { timeZone: "Asia/Kolkata", slots: ["18:00", "10:00"] };

  test("Asia/Kolkata slots are IST wall times", () => {
    const slots = slotsOnDay(ist, new Date("2026-12-10T00:00:00Z"), 0);
    expect(slots.map((s) => s.toISOString())).toEqual(["2026-12-10T04:30:00.000Z", "2026-12-10T12:30:00.000Z"]);
    expect(formatSlot(slots[0], "Asia/Kolkata")).toContain("10:00");
  });
  test("next free slot skips the past and reservations", () => {
    const now = new Date("2026-12-10T05:00:00Z"); // 10:30 IST
    expect(nextFreeSlot(ist, now, [])?.toISOString()).toBe("2026-12-10T12:30:00.000Z");
    expect(nextFreeSlot(ist, now, [new Date("2026-12-10T12:30:00Z")])?.toISOString()).toBe("2026-12-11T04:30:00.000Z");
  });
  test("no slots configured → no slot", () => {
    expect(nextFreeSlot({ timeZone: "Asia/Kolkata", slots: [] }, new Date(), [])).toBeNull();
  });
  test("DST spring-forward: a missing wall time moves forward, and two slots that collide become one", () => {
    const ny = { timeZone: "America/New_York", slots: ["02:30", "03:30", "09:00"] };
    const day = slotsOnDay(ny, new Date("2027-03-14T12:00:00Z"), 0); // 14 Mar 2027 clocks go 02:00 → 03:00
    expect(day.map((s) => s.toISOString())).toEqual(["2027-03-14T07:30:00.000Z", "2027-03-14T13:00:00.000Z"]);
  });
  test("DST fall-back: a repeated wall time is its first occurrence, and 09:00 keeps local time", () => {
    const ny = { timeZone: "America/New_York", slots: ["01:30", "09:00"] };
    const before = slotsOnDay(ny, new Date("2027-11-06T12:00:00Z"), 0);
    const after = slotsOnDay(ny, new Date("2027-11-07T12:00:00Z"), 0);
    expect(before[1].toISOString()).toBe("2027-11-06T13:00:00.000Z"); // EDT
    expect(after[0].toISOString()).toBe("2027-11-07T05:30:00.000Z"); // first 01:30, still EDT
    expect(after[1].toISOString()).toBe("2027-11-07T14:00:00.000Z"); // EST
  });
  test("defaults: Asia/Kolkata, auto-post off", () => {
    expect(parseSchedule(null)).toEqual({ timeZone: "Asia/Kolkata", slots: ["10:00", "18:00"], autoPost: false });
    expect(parseSchedule({ timeZone: "Not/AZone", slots: ["25:00", "09:15"], autoPost: "yes" })).toEqual({ timeZone: "Asia/Kolkata", slots: ["09:15"], autoPost: false });
  });
});

describe("publishing payloads and retry rules", () => {
  const snapshot = { platform: "linkedin" as const, title: "T", caption: "Caption", hashtags: "#a", cta: "Do it", media: [{ url: "https://cdn.example.com/i.png", name: "i.png", type: "image" as const }] };

  test("one platform, the selected account, its own text and media, published now", () => {
    expect(buildCreatePost(snapshot, "acc_li_1")).toEqual({
      content: "Caption\n\nDo it\n\n#a",
      mediaItems: [{ type: "image", url: "https://cdn.example.com/i.png" }],
      platforms: [{ platform: "linkedin", accountId: "acc_li_1" }],
      publishNow: true,
    });
  });
  test("platform requirements are checked, unsupported ones are reported", () => {
    expect(publishProblems({ ...snapshot, platform: "instagram", media: [] })).toEqual(["Instagram needs an image or a video."]);
    expect(publishProblems({ ...snapshot, platform: "pinterest" })[0]).toContain("board");
    expect(publishProblems({ ...snapshot, platform: "tiktok" })[0]).toContain("consent");
    expect(publishProblems(snapshot)).toEqual([]);
  });
  test("YouTube carries its title", () => {
    const body = buildCreatePost({ ...snapshot, platform: "youtube", media: [{ url: "https://cdn.example.com/v.mp4", name: "v.mp4", type: "video" }] }, "yt1");
    expect(body.platforms[0].platformSpecificData).toEqual({ title: "T", visibility: "public" });
  });
  test("reading Zernio's post into an outcome", () => {
    const post = { _id: "p1", status: "published", platforms: [{ platform: "linkedin", accountId: "acc", status: "published", platformPostId: "urn:1", platformPostUrl: "https://linkedin.com/x" }] };
    expect(outcomeFromPost(post, "linkedin", "acc")).toEqual({ kind: "published", zernioPostId: "p1", platformPostId: "urn:1", postUrl: "https://linkedin.com/x", publishedAt: null });
    expect(outcomeFromPost({ _id: "p2", status: "failed", platforms: [{ platform: "linkedin", accountId: "acc", status: "failed", errorMessage: "Token expired", errorCategory: "auth_expired" }] }, "linkedin", "acc"))
      .toEqual({ kind: "failed", zernioPostId: "p2", error: "Token expired", category: "auth_expired" });
    expect(outcomeFromPost({ _id: "p3", status: "scheduled", platforms: [] }, "linkedin", "acc")).toEqual({ kind: "pending", zernioPostId: "p3" });
  });
  test("retry eligibility protects against duplicates", () => {
    const now = new Date("2026-12-10T12:00:00Z");
    const base = { status: "failed" as const, zernioPostId: null, lastFailureDefinitive: false, retryCount: 1 };
    expect(retryEligibility({ ...base, firstAttemptAt: new Date(now.getTime() - 60_000) }, now).ok).toBe(true);
    expect(retryEligibility({ ...base, firstAttemptAt: new Date(now.getTime() - IDEMPOTENCY_WINDOW_MS - 1) }, now).ok).toBe(false);
    expect(retryEligibility({ ...base, firstAttemptAt: new Date(0), zernioPostId: "p1" }, now).ok).toBe(true);
    expect(retryEligibility({ ...base, firstAttemptAt: new Date(0), lastFailureDefinitive: true }, now).ok).toBe(true);
    expect(retryEligibility({ ...base, status: "published", firstAttemptAt: null }, now).ok).toBe(false);
    expect(autoRetryable({ ...base, firstAttemptAt: now, retryCount: AUTO_RETRY_LIMIT }, now)).toBe(false);
    expect(autoRetryable({ ...base, firstAttemptAt: now, lastFailureDefinitive: true }, now)).toBe(false);
    expect(autoRetryable({ ...base, firstAttemptAt: now, zernioPostId: "p", definitiveCategory: "auth_expired" }, now)).toBe(false);
    expect(autoRetryable({ ...base, firstAttemptAt: now, zernioPostId: "p", definitiveCategory: "platform_error" }, now)).toBe(true);
  });
});

describe("webhook signatures", () => {
  const secret = "test";
  const body = JSON.stringify({ id: "evt_1", event: "post.published", post: { id: "p1", status: "published" } });

  test("valid HMAC-SHA256 hex passes; anything else fails", () => {
    expect(verifySignature(body, signBody(body, secret), secret)).toBe(true);
    expect(verifySignature(body, signBody(body, "other-secret"), secret)).toBe(false);
    expect(verifySignature(body + " ", signBody(body, secret), secret)).toBe(false);
    expect(verifySignature(body, null, secret)).toBe(false);
    expect(verifySignature(body, "zz", secret)).toBe(false);
    expect(verifySignature(body, signBody(body, secret), null)).toBe(false); // no secret configured: never accept
  });
  test("parsing", () => {
    expect(parseEvent(JSON.parse(body))).toMatchObject({ id: "evt_1", event: "post.published" });
    expect(parseEvent({ event: "x" })).toBeNull();
    expect(parseEvent({ event: "x" }, "evt_h")?.id).toBe("evt_h");
  });
});

describe("analytics snapshots", () => {
  test("available metrics are numbers; unavailable ones are null and listed, never 0", () => {
    const raw = { posts: [{ _id: "p1", platform: "twitter", platformPostUrl: "https://x.com/a/1", analytics: { impressions: 900, likes: 12, comments: 3, shares: 1, clicks: 7, views: 0, reach: 55, saves: 4 } }] };
    const snap = normalizeAnalytics("twitter", raw, "p1");
    expect(snap.metrics).toEqual({ likes: 12, comments: 3, views: 0, reach: null, impressions: 900, shares: 1, saves: null, clicks: 7 });
    expect(snap.unavailable.sort()).toEqual(["reach", "saves"]);
    expect(snap.platformPostUrl).toBe("https://x.com/a/1");
  });
  test("Google Business Profile: nothing available", () => {
    const snap = normalizeAnalytics("googlebusiness", { posts: [{ _id: "p", analytics: { likes: 5 } }] }, "p");
    expect(Object.values(snap.metrics).every((v) => v === null)).toBe(true);
    expect(snap.unavailable).toHaveLength(8);
  });
  test("a documented metric not yet synced is null but not 'unavailable'", () => {
    const snap = normalizeAnalytics("instagram", { analytics: { likes: 3 } }, "p");
    expect(snap.metrics.likes).toBe(3);
    expect(snap.metrics.reach).toBeNull();
    expect(snap.unavailable).toEqual(["clicks"]);
  });
});

describe("credential redaction", () => {
  test("Baserow sign-in JWTs, their header and token-ish JSON keys and query parameters", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyX2lkIjoxfQ.abcDEFghiJKLmnoPQRstu";
    for (const text of [
      `Authorization: JWT ${jwt}`, `failed: ${jwt}`, `{"access_token":"${jwt}"}`, `{"refresh_token":"r-${jwt}"}`,
      `{"jwt":"${jwt}"}`, `https://b.test/api/?jwt=${jwt}&x=1`,
    ]) expect(redact(text)).not.toContain(jwt.slice(-12));
    expect(redact("https://b.test/?password=hunter22&email=a%40b.c")).toBe("https://b.test/?password=[redacted]&email=a%40b.c");
    expect(redact('{"email":"a@b.c","password":"Pa ss w0rd!"}')).toBe('{"email":"a@b.c","password":"[redacted]"}');
    expect(redact("Baserow answered HTTP 400: ERROR_REQUEST_BODY_VALIDATION")).toBe("Baserow answered HTTP 400: ERROR_REQUEST_BODY_VALIDATION");
  });

  const key = `sk_${"ab12".repeat(16)}`;
  test("keys, bearer headers and token parameters are masked", () => {
    expect(redact(`failed with ${key}`)).not.toContain(key);
    expect(redact("Authorization: Bearer abc.def.ghi-123")).toBe("Authorization: Bearer [redacted]");
    expect(redact("https://x.test/cb?token=s3cr3t&ok=1")).toBe("https://x.test/cb?token=[redacted]&ok=1");
    expect(safeMessage(new Error(`boom ${"Z".repeat(32)} end`))).toBe("boom [redacted] end");
    expect(safeMessage("explicit secret value here", ["secret value"])).toBe("explicit [redacted] here");
    expect(maskSecret(key)).toBe("sk_…ab12");
  });
});

describe("Zernio transport (mocked; nothing reaches Zernio)", () => {
  const key = `sk_${"cd34".repeat(16)}`;
  type Call = { url: string; init?: RequestInit };
  function mock(responses: (call: Call) => Response): { fetch: FetchLike; calls: Call[] } {
    const calls: Call[] = [];
    return { calls, fetch: async (url, init) => { calls.push({ url, init }); return responses({ url, init }); } };
  }
  const failure = (promise: Promise<unknown>) => promise.then(() => { throw new Error("expected a failure"); }, (error: unknown) => error as ZernioError);
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

  test("auth is a Bearer header, never a URL parameter", async () => {
    const m = mock(() => json(200, { profiles: [{ _id: "pr1", name: "Main" }] }));
    await zernioClient(key, { fetch: m.fetch }).listProfiles();
    expect(m.calls[0].url).toBe("https://zernio.com/api/v1/profiles");
    expect(m.calls[0].url).not.toContain(key);
    expect((m.calls[0].init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${key}`);
  });
  test("create sends the Idempotency-Key", async () => {
    const m = mock(() => json(201, { post: { _id: "p1", status: "published" } }));
    await zernioClient(key, { fetch: m.fetch }).createPost({ content: "x", platforms: [{ platform: "twitter", accountId: "a" }], publishNow: true }, "idem-1");
    expect(m.calls[0].init?.method).toBe("POST");
    expect((m.calls[0].init?.headers as Record<string, string>)["Idempotency-Key"]).toBe("idem-1");
  });
  test("account checks only read", async () => {
    const m = mock(() => json(200, { accounts: [{ accountId: "a", canPost: true }] }));
    await zernioClient(key, { fetch: m.fetch }).accountsHealth({ platform: "linkedin" });
    expect(m.calls.every((c) => (c.init?.method ?? "GET") === "GET")).toBe(true);
    expect(m.calls.some((c) => c.url.includes("/v1/posts"))).toBe(false);
  });
  test("errors: never echo the key; 4xx definitive, 429 and network not", async () => {
    const leak = mock(() => json(400, { error: `bad request for key ${key}`, code: "invalid_field_value" }));
    const error = await failure(zernioClient(key, { fetch: leak.fetch }).listAccounts());
    expect(error).toBeInstanceOf(ZernioError);
    expect(error.message).not.toContain(key);
    expect(error.definitive).toBe(true);
    const limited = mock(() => json(429, { error: "slow down" }, { "retry-after": "30" }));
    const e429 = await failure(zernioClient(key, { fetch: limited.fetch }).listAccounts());
    expect([e429.definitive, e429.retryAfterSeconds]).toEqual([false, 30]);
    const down = await failure(zernioClient(key, { fetch: async () => { throw new Error(`socket ${key}`); } }).listAccounts());
    expect([down.definitive, down.message.includes(key)]).toEqual([false, false]);
  });
  test("duplicate_content exposes the existing post id", async () => {
    const m = mock(() => json(409, { error: "This exact content is already scheduled", details: { existingPostId: "p9" } }));
    const error = await failure(zernioClient(key, { fetch: m.fetch }).createPost({ content: "x", platforms: [{ platform: "twitter", accountId: "a" }], publishNow: true }, "k"));
    expect(error.status).toBe(409);
    expect(error.details?.existingPostId).toBe("p9");
  });
});

/**
 * Fake Baserow and Zernio transports for Social Media tests: in-memory, with
 * switches for the failures the publisher must survive (Baserow down, a lost
 * create response, a platform failure). Nothing here reaches a network.
 * Used by scripts/e2e/social-media.ts and scripts/e2e/social-ui.ts.
 */
import assert from "node:assert/strict";
import { DEFAULT_DISPATCH_FIELDS, type BaserowField, type BaserowRow } from "@/lib/social/mapping";
import { REVIEW_FIELDS, SOCIAL_ASSET_FIELDS, socialAssetRow } from "./socialAssets";

/* ------------------------------------------------------------ fake Baserow */

export const CONTENT_TABLE = 701;
export const DISPATCH_TABLE = 702;
export const DISPATCH_FIELDS: BaserowField[] = Object.entries(DEFAULT_DISPATCH_FIELDS).map(([key, name], i) => ({
  id: 5000 + i, name,
  type: ["approvedAt", "scheduledFor", "publishedAt", "lastAttemptAt"].includes(key) ? "date" : key === "retryCount" ? "number" : "text",
  date_include_time: true,
}));

export function fakeBaserow() {
  const tables = new Map<number, Map<number, BaserowRow>>([[CONTENT_TABLE, new Map()], [DISPATCH_TABLE, new Map()]]);
  for (const id of [10, 11, 12]) tables.get(CONTENT_TABLE)!.set(id, socialAssetRow(id));
  let nextRow = 1;
  const state = { down: false, writes: [] as { method: string; table: number; row: number; body: Record<string, unknown> }[], reads: 0 };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
    if (state.down) throw new Error("ECONNREFUSED");
    const url = new URL(input);
    const path = url.pathname.replace(/^\/api\/database\//, "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (path === "tokens/check/") return json({ token: "OK" });
    if (path === "tables/all-tables/") return json([{ id: CONTENT_TABLE, name: "Social_Assets", database_id: 1 }, { id: DISPATCH_TABLE, name: "Social_Dispatches", database_id: 1 }]);
    let match = /^fields\/table\/(\d+)\/$/.exec(path);
    if (match) return json(Number(match[1]) === CONTENT_TABLE ? [...SOCIAL_ASSET_FIELDS, ...REVIEW_FIELDS] : DISPATCH_FIELDS);
    match = /^rows\/table\/(\d+)\/(?:(\d+)\/)?$/.exec(path);
    if (match) {
      const table = tables.get(Number(match[1]))!;
      if (match[2]) {
        const id = Number(match[2]);
        const row = table.get(id);
        if (!row) return json({ error: "ERROR_ROW_DOES_NOT_EXIST" }, 404);
        if (method === "PATCH") {
          Object.assign(row, body);
          state.writes.push({ method, table: Number(match[1]), row: id, body });
        } else state.reads++;
        return json(row);
      }
      if (method === "POST") {
        const row = { id: nextRow++, ...body } as BaserowRow;
        table.set(row.id, row);
        state.writes.push({ method, table: Number(match[1]), row: row.id, body });
        return json(row);
      }
      const filters = url.searchParams.get("filters");
      let rows = [...table.values()];
      if (filters) {
        const filter = (JSON.parse(filters) as { filters: { field: string; value: string }[] }).filters[0];
        rows = rows.filter((row) => row[filter.field] === filter.value);
      }
      return json({ count: rows.length, next: null, previous: null, results: rows });
    }
    return json({ error: "not found" }, 404);
  };
  return { tables, state, fetch: fetchImpl, content: tables.get(CONTENT_TABLE)! };
}

/* ------------------------------------------------------------- fake Zernio */

type FakePost = { _id: string; status: string; content: string; mediaItems?: unknown[]; platforms: Record<string, unknown>[] };

export function fakeZernio() {
  const accountsList = [
    { _id: "z_ig_1", platform: "instagram", username: "brand.ig", displayName: "Brand IG", isActive: true, profileId: "prof_1" },
    { _id: "z_li_1", platform: "linkedin", username: "brand-li", displayName: "Brand Page", isActive: true, profileId: "prof_1" },
    { _id: "z_li_2", platform: "linkedin", username: "founder-li", displayName: "Founder", isActive: true, profileId: "prof_1" },
    { _id: "z_x_1", platform: "twitter", username: "@brand", displayName: "Brand X", isActive: true, profileId: "prof_1" },
    { _id: "z_gbp_1", platform: "googlebusiness", username: "Brand Office", displayName: "Brand Office", isActive: true, profileId: "prof_1" },
  ];
  const posts = new Map<string, FakePost>();
  const byKey = new Map<string, string>();
  const state = {
    calls: [] as { method: string; path: string }[],
    creates: 0,
    /** next create: "ok" | lose the response after creating | the platform fails */
    nextCreate: [] as ("ok" | "lose-response" | "platform-fail")[],
  };
  let id = 1;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const path = url.pathname.replace(/^\/api/, "");
    const method = init?.method ?? "GET";
    state.calls.push({ method, path });
    const headers = (init?.headers ?? {}) as Record<string, string>;
    assert.match(headers.Authorization ?? "", /^Bearer sk_/, "every Zernio call carries the key as a Bearer header");
    assert.ok(!input.includes("sk_"), "the key is never in a URL");
    if (path === "/v1/profiles") return json({ profiles: [{ _id: "prof_1", name: "Main", isDefault: true }] });
    if (path === "/v1/accounts") return json({ accounts: accountsList });
    if (path === "/v1/accounts/health") {
      const platform = url.searchParams.get("platform");
      return json({ accounts: accountsList.filter((a) => !platform || a.platform === platform).map((a) => ({ accountId: a._id, platform: a.platform, status: "healthy", canPost: true, tokenValid: true, needsReconnect: false })) });
    }
    const connect = /^\/v1\/connect\/([a-z]+)$/.exec(path);
    if (connect) return json({ authUrl: `https://auth.example.com/${connect[1]}?state=x`, state: "x" });
    if (path === "/v1/posts" && method === "POST") {
      const key = headers["Idempotency-Key"];
      assert.ok(key, "every create carries an Idempotency-Key");
      const existing = byKey.get(key);
      if (existing) return json({ post: posts.get(existing) }, 200); // documented replay
      const body = JSON.parse(String(init?.body)) as { content: string; mediaItems?: unknown[]; platforms: { platform: string; accountId: string }[] };
      const mode = state.nextCreate.shift() ?? "ok";
      const postId = `post_${id++}`;
      const target = body.platforms[0];
      const ok = mode !== "platform-fail";
      const post: FakePost = {
        _id: postId, status: ok ? "published" : "failed", content: body.content, mediaItems: body.mediaItems,
        platforms: [{ platform: target.platform, accountId: target.accountId, status: ok ? "published" : "failed",
          ...(ok ? { platformPostId: `pp_${postId}`, platformPostUrl: `https://social.example.com/${postId}` } : { errorMessage: "Temporary platform outage", errorCategory: "platform_error", errorSource: "platform" }) }],
      };
      posts.set(postId, post);
      byKey.set(key, postId);
      state.creates++;
      if (mode === "lose-response") throw new Error("socket hang up");
      return json({ post }, ok ? 201 : 207);
    }
    const get = /^\/v1\/posts\/([^/]+)$/.exec(path);
    if (get) return json({ post: posts.get(get[1]) });
    const retry = /^\/v1\/posts\/([^/]+)\/retry$/.exec(path);
    if (retry) {
      const post = posts.get(retry[1])!;
      post.status = "published";
      post.platforms = post.platforms.map((p) => ({ ...p, status: "published", platformPostId: `pp_${post._id}`, platformPostUrl: `https://social.example.com/${post._id}`, errorMessage: undefined }));
      return json({ post });
    }
    if (path === "/v1/analytics") {
      const postId = url.searchParams.get("postId")!;
      return json({ overview: { lastSync: "2026-12-11T00:00:00Z" }, posts: [{ _id: postId, platformPostUrl: `https://social.example.com/${postId}`, analytics: { impressions: 1200, reach: 800, likes: 40, comments: 5, shares: 3, saves: 9, clicks: 11, views: 300 } }] });
    }
    const del = /^\/v1\/accounts\/([^/]+)$/.exec(path);
    if (del && method === "DELETE") return json({ success: true });
    return json({ error: "not found" }, 404);
  };
  return { state, posts, fetch: fetchImpl };
}

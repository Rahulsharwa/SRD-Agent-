"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { Callout } from "@/components/settings/SettingsKit";
import { REVIEW_STATUSES, type PostView, type ReviewStatus, type SocialAccountView } from "@/lib/social/contract";
import { PostRow } from "./posts/PostRow";
import { PostsToolbar, type StatusFilter } from "./posts/PostsToolbar";
import { socialApi } from "./kit";

type PostsPage = { posts: PostView[]; tableId: number; writesEnabled: boolean; truncated: boolean };

/**
 * Social Media → Posts: every Baserow content row as a compact row that
 * opens into its per-platform preview, the review (Approve / Request
 * changes / Reject, bound to the exact revision shown) and its dispatches.
 * The pieces live in ./posts/.
 */
export function PostsBoard({ initial, accounts, timeZone, autoPost }: { initial: PostsPage; accounts: SocialAccountView[]; timeZone: string; autoPost: boolean }) {
  const [page, setPage] = useState(initial);
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const visible = useMemo(() => page.posts.filter((p) => {
    if (filter !== "all" && p.review.status !== filter) return false;
    const q = query.trim().toLowerCase();
    return !q || [p.title, p.assetId, p.campaign, String(p.recordId)].some((v) => v.toLowerCase().includes(q));
  }), [page.posts, filter, query]);
  const counts = useMemo(
    () => Object.fromEntries(REVIEW_STATUSES.map((s) => [s, page.posts.filter((p) => p.review.status === s).length])) as Record<ReviewStatus, number>,
    [page.posts],
  );

  async function refresh(sync = false) {
    setBusy(true);
    setError("");
    try {
      if (sync) await socialApi("outbox/flush", { body: {} });
      setPage(await socialApi<PostsPage>("posts"));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not refresh.");
    } finally {
      setBusy(false);
    }
  }
  const replace = (post: PostView) => setPage((p) => ({ ...p, posts: p.posts.map((x) => (x.recordId === post.recordId ? post : x)) }));

  return (
    <div className="flex flex-col gap-4">
      {!page.writesEnabled && (
        <Callout tone="warning" title="Approvals are off">
          The Baserow mapping has not validated, so review status cannot be written back yet.{" "}
          <Link className="underline underline-offset-2" href="/settings/social-media">Fix it in Settings</Link>
        </Callout>
      )}
      {error && <Callout tone="error">{error}</Callout>}

      <PostsToolbar
        filter={filter} onFilter={setFilter} counts={counts} total={page.posts.length}
        query={query} onQuery={setQuery} busy={busy} onRefresh={() => void refresh(true)}
      />

      {visible.length === 0 ? (
        <div className="flex flex-col items-center gap-1 rounded-xl px-6 py-12 text-center ring-1 ring-inset ring-stroke-soft-200">
          <p className="text-label-md text-text-strong-950">{page.posts.length === 0 ? "No posts yet" : "No posts match"}</p>
          <p className="max-w-sm text-paragraph-sm text-text-sub-600">
            {page.posts.length === 0
              ? "When n8n writes rows to the Baserow content table, they appear here for review."
              : "Try another status or clear the search."}
          </p>
        </div>
      ) : (
        <ul className="flex flex-col gap-2">
          {visible.map((post, index) => (
            <PostRow
              key={post.recordId}
              post={post}
              accounts={accounts}
              timeZone={timeZone}
              writesEnabled={page.writesEnabled}
              defaultOpen={index === 0 && post.review.status === "waiting_approval"}
              onChange={replace}
              onReload={() => refresh()}
            />
          ))}
        </ul>
      )}

      <p className="text-paragraph-xs text-text-soft-400">
        {page.truncated ? "Showing the first 500 rows. " : ""}
        {autoPost ? "Auto-post is on: approved posts publish at their slot." : "Auto-post is off: approved posts wait in their slot until someone presses Publish now."}{" "}
        <Link className="underline underline-offset-2 hover:text-text-sub-600" href="/social/schedule">Schedule &amp; Auto Post</Link>
      </p>
    </div>
  );
}

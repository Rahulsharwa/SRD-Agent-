"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { RiExternalLinkLine, RiRefreshLine } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import { useDialogs } from "@/components/DialogProvider";
import { Callout } from "@/components/settings/SettingsKit";
import {
  composeText,
  PLATFORMS,
  REVIEW_STATUS_LABEL,
  REVIEW_STATUSES,
  type DispatchView,
  type PlatformContent,
  type PostView,
  type ReviewAction,
  type ReviewStatus,
  type SocialAccountView,
  type SocialPlatform,
} from "@/lib/social/contract";
import { cn } from "@/utils/cn";
import {
  accountLabel,
  DispatchStatusPill,
  inZone,
  NativeSelect,
  PlatformIcon,
  PlatformLabel,
  Pill,
  ReviewStatusPill,
  socialApi,
  when,
} from "./kit";

type PostsPage = { posts: PostView[]; tableId: number; writesEnabled: boolean; truncated: boolean };

/**
 * Social Media → Posts: every Baserow content row with its per-platform
 * previews, the review (Approve / Request changes / Reject, bound to the
 * exact revision shown) and its dispatches — one per platform and account —
 * with their publishing state.
 */
export function PostsBoard({ initial, accounts, timeZone, autoPost }: { initial: PostsPage; accounts: SocialAccountView[]; timeZone: string; autoPost: boolean }) {
  const [page, setPage] = useState(initial);
  const [filter, setFilter] = useState<ReviewStatus | "all">("all");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const visible = useMemo(() => page.posts.filter((p) => {
    if (filter !== "all" && p.review.status !== filter) return false;
    const q = query.trim().toLowerCase();
    return !q || [p.title, p.assetId, p.campaign, String(p.recordId)].some((v) => v.toLowerCase().includes(q));
  }), [page.posts, filter, query]);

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

  const counts = useMemo(() => Object.fromEntries(REVIEW_STATUSES.map((s) => [s, page.posts.filter((p) => p.review.status === s).length])), [page.posts]);

  return (
    <div className="flex flex-col gap-4">
      {!page.writesEnabled && (
        <Callout tone="warning" title="Approvals are off">
          The Baserow mapping has not validated, so AgentSDR will not write review status back yet.{" "}
          <Link className="underline" href="/settings/social-media">Fix it in Settings → Social Media</Link>.
        </Callout>
      )}
      {!autoPost && (
        <Callout tone="info">
          Auto-posting is off: approved posts are scheduled into slots but only go out when someone presses Publish now.{" "}
          <Link className="underline" href="/social/schedule">Schedule &amp; Auto Post</Link>
        </Callout>
      )}
      {page.truncated && <Callout tone="info">Showing the first 500 rows of the table.</Callout>}
      {error && <Callout tone="error">{error}</Callout>}

      <div className="flex flex-wrap items-center gap-2">
        <NativeSelect aria-label="Filter by review status" value={filter} onChange={(e) => setFilter(e.target.value as ReviewStatus | "all")}>
          <option value="all">All ({page.posts.length})</option>
          {REVIEW_STATUSES.map((s) => <option key={s} value={s}>{REVIEW_STATUS_LABEL[s]} ({counts[s]})</option>)}
        </NativeSelect>
        <input
          aria-label="Search posts"
          placeholder="Search title, asset or record ID"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="h-9 min-w-0 flex-1 rounded-lg bg-bg-white-0 px-2.5 text-paragraph-sm text-text-strong-950 ring-1 ring-inset ring-stroke-soft-200 placeholder:text-text-soft-400 focus:outline-none focus:ring-2 focus:ring-primary-base sm:max-w-xs"
        />
        <Button.Root variant="neutral" mode="stroke" size="small" disabled={busy} onClick={() => void refresh(true)}>
          <Button.Icon as={RiRefreshLine} />
          {busy ? "Refreshing…" : "Sync & refresh"}
        </Button.Root>
      </div>

      {visible.length === 0 ? (
        <p className="rounded-xl p-6 text-center text-paragraph-sm text-text-sub-600 ring-1 ring-inset ring-stroke-soft-200">
          {page.posts.length === 0 ? "The content table has no rows yet." : "No posts match."}
        </p>
      ) : (
        <ul className="flex flex-col gap-4">
          {visible.map((post) => (
            <PostCard key={post.recordId} post={post} accounts={accounts} timeZone={timeZone} writesEnabled={page.writesEnabled} onChange={replace} onReload={() => refresh()} />
          ))}
        </ul>
      )}
    </div>
  );
}

function PostCard({ post, accounts, timeZone, writesEnabled, onChange, onReload }: {
  post: PostView; accounts: SocialAccountView[]; timeZone: string; writesEnabled: boolean;
  onChange: (post: PostView) => void; onReload: () => Promise<void>;
}) {
  const [tab, setTab] = useState<SocialPlatform | undefined>(post.variants[0]?.platform);
  const variant = post.variants.find((v) => v.platform === tab) ?? post.variants[0];

  return (
    <li className="overflow-hidden rounded-xl bg-bg-white-0 ring-1 ring-inset ring-stroke-soft-200">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-stroke-soft-200 px-4 py-3">
        <div className="min-w-0">
          <h3 className="text-label-md text-text-strong-950">{post.title || "Untitled"}</h3>
          <p className="mt-0.5 text-paragraph-xs text-text-sub-600">
            Asset {post.assetId || "—"} · Record #{post.recordId}{post.campaign && ` · ${post.campaign}`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ReviewStatusPill status={post.review.status} />
          {post.dispatches.length > 0 && <span className="text-paragraph-xs text-text-sub-600">{post.dispatches.length} dispatch{post.dispatches.length === 1 ? "" : "es"}</span>}
        </div>
      </header>

      {post.review.invalidated && (
        <Callout tone="warning" className="mx-4 mt-3">
          The content changed after it was approved ({when(post.review.contentUpdatedAt)}). The approval was withdrawn and its slots released; review it again.
        </Callout>
      )}
      {post.review.feedback && (
        <p className="mx-4 mt-3 rounded-lg bg-bg-weak-50 px-3 py-2 text-paragraph-xs text-text-sub-600">
          <span className="text-label-xs text-text-strong-950">Feedback</span>
          {post.review.reviewerName && ` from ${post.review.reviewerName}`}{post.review.reviewedAt && `, ${when(post.review.reviewedAt)}`}: {post.review.feedback}
        </p>
      )}

      <div className="grid gap-4 p-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="min-w-0">
          {post.variants.length === 0 ? (
            <p className="text-paragraph-sm text-text-sub-600">No platform content mapped on this row.</p>
          ) : (
            <>
              <div role="tablist" className="mb-3 flex flex-wrap gap-1.5">
                {post.variants.map((v) => (
                  <button
                    key={v.platform}
                    role="tab"
                    aria-selected={v.platform === variant?.platform}
                    onClick={() => setTab(v.platform)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-label-xs ring-1 ring-inset",
                      v.platform === variant?.platform ? "bg-bg-weak-50 text-text-strong-950 ring-stroke-sub-300" : "text-text-sub-600 ring-stroke-soft-200 hover:bg-bg-weak-50",
                    )}
                  >
                    <PlatformIcon platform={v.platform} />
                    {PLATFORMS[v.platform].label}
                  </button>
                ))}
              </div>
              {variant && <Preview content={variant} title={post.title} />}
            </>
          )}
        </div>
        <ReviewPanel post={post} accounts={accounts} writesEnabled={writesEnabled} onChange={onChange} />
      </div>

      {post.dispatches.length > 0 && (
        <Dispatches dispatches={post.dispatches} accounts={accounts} timeZone={timeZone} onReload={onReload} />
      )}
    </li>
  );
}

function Preview({ content, title }: { content: PlatformContent; title: string }) {
  const info = PLATFORMS[content.platform];
  const text = composeText(content);
  const over = info.textLimit && text.length > info.textLimit;
  return (
    <div className="flex flex-col gap-2">
      <div className="overflow-hidden rounded-xl ring-1 ring-inset ring-stroke-soft-200">
        <div className="flex items-center gap-2 px-3 py-2" style={{ borderTop: `3px solid ${info.color}` }}>
          <PlatformIcon platform={content.platform} className="size-5" />
          <span className="text-label-sm text-text-strong-950">{info.label} preview</span>
        </div>
        {content.media.length > 0 && (
          <div className={cn("grid gap-0.5 bg-bg-weak-50", content.media.length > 1 && "grid-cols-2")}>
            {content.media.slice(0, 4).map((m) => m.type === "video" ? (
              <video key={m.url} src={m.url} controls preload="metadata" className="aspect-square w-full object-cover" />
            ) : (
              // eslint-disable-next-line @next/next/no-img-element -- Baserow file URLs on any host
              <img key={m.url} src={m.url} alt={m.name || title} loading="lazy" className="aspect-square w-full object-cover" />
            ))}
          </div>
        )}
        <p className="whitespace-pre-wrap break-words px-3 py-3 text-paragraph-sm text-text-strong-950">{text || <span className="text-text-soft-400">No text.</span>}</p>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-paragraph-xs">
        <dt className="text-text-sub-600">Caption</dt><dd className="text-text-strong-950">{content.caption ? `${content.caption.length} chars` : "—"}</dd>
        <dt className="text-text-sub-600">Hashtags</dt><dd className="break-words text-text-strong-950">{content.hashtags || "—"}</dd>
        <dt className="text-text-sub-600">CTA</dt><dd className="break-words text-text-strong-950">{content.cta || "—"}</dd>
        <dt className="text-text-sub-600">Media</dt><dd className="text-text-strong-950">{content.media.length ? content.media.map((m) => m.name || m.type).join(", ") : "none"}</dd>
      </dl>
      {over && <p className="text-paragraph-xs text-warning-dark">{text.length} characters; {info.label} allows {info.textLimit}.</p>}
      {info.media !== "optional" && content.media.length === 0 && (
        <p className="text-paragraph-xs text-warning-dark">{info.label} needs {info.media === "video" ? "a video" : "an image or video"}; this will not publish without one.</p>
      )}
      {info.publishUnavailable && <p className="text-paragraph-xs text-warning-dark">Publishing unavailable: {info.publishUnavailable}</p>}
    </div>
  );
}

function ReviewPanel({ post, accounts, writesEnabled, onChange }: { post: PostView; accounts: SocialAccountView[]; writesEnabled: boolean; onChange: (post: PostView) => void }) {
  const dialogs = useDialogs();
  const usable = accounts.filter((a) => a.status !== "disconnected");
  const initialSelection = () => {
    const current = post.dispatches.filter((d) => d.status !== "cancelled").map((d) => d.accountId);
    if (current.length) return new Set(current);
    return new Set(usable.filter((a) => a.isDefault && post.targets.includes(a.platform) && !PLATFORMS[a.platform].publishUnavailable).map((a) => a.id));
  };
  const [selected, setSelected] = useState<Set<string>>(initialSelection);
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState<ReviewAction | null>(null);
  const [error, setError] = useState("");

  async function review(action: ReviewAction) {
    if (action === "reject") {
      const ok = await dialogs.confirm({ title: "Reject this post?", description: "Its dispatches are cancelled. It can be approved again later.", confirmLabel: "Reject", variant: "error" });
      if (!ok) return;
    }
    setBusy(action);
    setError("");
    try {
      onChange(await socialApi<PostView>(`posts/${post.recordId}/review`, { body: { action, feedback, accountIds: action === "approve" ? [...selected] : undefined } }));
      setFeedback("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save the review.");
    } finally {
      setBusy(null);
    }
  }

  const targetAccounts = post.targets.map((platform) => ({ platform, list: usable.filter((a) => a.platform === platform) }));
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <p className="text-label-sm text-text-strong-950">Publish to</p>
      {targetAccounts.length === 0 && <p className="text-paragraph-xs text-text-sub-600">No platform content on this row.</p>}
      <ul className="flex flex-col gap-2">
        {targetAccounts.map(({ platform, list }) => (
          <li key={platform} className="flex flex-col gap-1">
            <PlatformLabel platform={platform} className="text-label-xs text-text-strong-950" />
            {PLATFORMS[platform].publishUnavailable ? (
              <p className="pl-5 text-paragraph-xs text-text-soft-400">Unavailable for publishing.</p>
            ) : list.length === 0 ? (
              <p className="pl-5 text-paragraph-xs text-text-soft-400">No account connected. <Link href="/settings/social-media" className="underline">Connect one</Link>.</p>
            ) : list.map((account) => (
              <label key={account.id} className="flex cursor-pointer items-center gap-2 pl-5 text-paragraph-xs text-text-strong-950">
                <input
                  type="checkbox"
                  className="size-3.5 accent-[var(--primary-base,#335CFF)]"
                  checked={selected.has(account.id)}
                  onChange={(e) => setSelected((s) => { const n = new Set(s); if (e.target.checked) n.add(account.id); else n.delete(account.id); return n; })}
                />
                {accountLabel(account)}
                <span className="text-text-soft-400">{account.zernioAccountId}</span>
                {account.status !== "active" && <Pill tone="warning">{account.status.replace("_", " ")}</Pill>}
              </label>
            ))}
          </li>
        ))}
      </ul>
      <textarea
        aria-label="Feedback"
        placeholder="Feedback for the writer (required to request changes or reject)"
        value={feedback}
        onChange={(e) => setFeedback(e.target.value)}
        rows={3}
        maxLength={2000}
        className="w-full rounded-lg bg-bg-white-0 px-2.5 py-2 text-paragraph-sm text-text-strong-950 ring-1 ring-inset ring-stroke-soft-200 placeholder:text-text-soft-400 focus:outline-none focus:ring-2 focus:ring-primary-base"
      />
      {error && <Callout tone="error">{error}</Callout>}
      <div className="flex flex-wrap gap-2">
        <Button.Root variant="primary" mode="filled" size="small" disabled={!writesEnabled || busy !== null || selected.size === 0} onClick={() => void review("approve")}>
          {busy === "approve" ? "Approving…" : post.review.status === "approved" ? "Update approval" : "Approve"}
        </Button.Root>
        <Button.Root variant="neutral" mode="stroke" size="small" disabled={!writesEnabled || busy !== null || !feedback.trim()} onClick={() => void review("request_changes")}>
          {busy === "request_changes" ? "Saving…" : "Request changes"}
        </Button.Root>
        <Button.Root variant="error" mode="stroke" size="small" disabled={!writesEnabled || busy !== null || !feedback.trim()} onClick={() => void review("reject")}>
          {busy === "reject" ? "Saving…" : "Reject"}
        </Button.Root>
      </div>
      <p className="text-paragraph-xs text-text-soft-400">
        Approval covers exactly the content shown. If the row changes in Baserow, the approval is withdrawn automatically.
        {post.review.reviewedAt && ` Last review: ${post.review.reviewerName ?? "someone"}, ${when(post.review.reviewedAt)}.`}
      </p>
    </div>
  );
}

function Dispatches({ dispatches, accounts, timeZone, onReload }: { dispatches: DispatchView[]; accounts: SocialAccountView[]; timeZone: string; onReload: () => Promise<void> }) {
  const dialogs = useDialogs();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");

  async function act(key: string, fn: () => Promise<unknown>) {
    setBusy(key);
    setError("");
    try {
      await fn();
      await onReload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "That did not work.");
      await onReload().catch(() => undefined);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="border-t border-stroke-soft-200 px-4 py-3">
      <p className="mb-2 text-label-sm text-text-strong-950">Dispatches</p>
      {error && <Callout tone="error" className="mb-2">{error}</Callout>}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] text-left text-paragraph-xs">
          <thead className="text-text-sub-600">
            <tr>
              <th className="py-1.5 pr-3 font-medium">Platform</th>
              <th className="py-1.5 pr-3 font-medium">Account</th>
              <th className="py-1.5 pr-3 font-medium">Status</th>
              <th className="py-1.5 pr-3 font-medium">Scheduled</th>
              <th className="py-1.5 pr-3 font-medium">Result</th>
              <th className="py-1.5 font-medium"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-stroke-soft-200 align-top">
            {dispatches.map((d) => {
              const others = accounts.filter((a) => a.platform === d.platform && a.status !== "disconnected");
              const canChange = ["waiting_approval", "scheduled"].includes(d.status) && others.length > 1;
              return (
                <tr key={d.id}>
                  <td className="py-2 pr-3"><PlatformLabel platform={d.platform} /></td>
                  <td className="py-2 pr-3">
                    {canChange ? (
                      <NativeSelect
                        aria-label="Destination account"
                        value={d.accountId}
                        disabled={busy !== null}
                        className="h-7 text-paragraph-xs"
                        onChange={(e) => void act(`acct-${d.id}`, () => socialApi(`dispatches/${d.id}/account`, { method: "PUT", body: { accountId: e.target.value } }))}
                      >
                        {others.map((a) => <option key={a.id} value={a.id}>{accountLabel(a)}</option>)}
                      </NativeSelect>
                    ) : (
                      <span className="text-text-strong-950">{d.accountLabel}</span>
                    )}
                    <div className="text-text-soft-400">{d.zernioAccountId}</div>
                  </td>
                  <td className="py-2 pr-3">
                    <DispatchStatusPill status={d.status} />
                    {d.retryCount > 0 && <div className="mt-1 text-text-soft-400">{d.retryCount} retr{d.retryCount === 1 ? "y" : "ies"}</div>}
                  </td>
                  <td className="py-2 pr-3 text-text-strong-950">{inZone(d.scheduledFor, timeZone)}</td>
                  <td className="max-w-[260px] py-2 pr-3">
                    {d.status === "published" ? (
                      <span className="flex flex-col gap-0.5">
                        <span className="text-text-strong-950">{when(d.publishedAt)}</span>
                        {d.postUrl && (
                          <a href={d.postUrl} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-primary-base hover:underline">
                            View post <RiExternalLinkLine className="size-3" aria-hidden />
                          </a>
                        )}
                      </span>
                    ) : d.lastError ? (
                      <span className="break-words text-error-base">{d.lastError}</span>
                    ) : d.lastAttemptAt ? (
                      <span className="text-text-sub-600">Last attempt {when(d.lastAttemptAt)}</span>
                    ) : <span className="text-text-soft-400">—</span>}
                    {d.zernioPostId && <div className="text-text-soft-400">Zernio {d.zernioPostId}</div>}
                  </td>
                  <td className="py-2">
                    <div className="flex flex-wrap justify-end gap-1">
                      {d.status === "scheduled" && (
                        <Button.Root variant="primary" mode="lighter" size="xxsmall" disabled={busy !== null}
                          onClick={async () => {
                            const ok = await dialogs.confirm({ title: "Publish now?", description: `This posts to ${PLATFORMS[d.platform].label} as ${d.accountLabel} immediately, instead of at the slot.`, confirmLabel: "Publish now" });
                            if (ok) void act(`pub-${d.id}`, () => socialApi(`dispatches/${d.id}/publish`, { body: {} }));
                          }}>
                          {busy === `pub-${d.id}` ? "Publishing…" : "Publish now"}
                        </Button.Root>
                      )}
                      {d.status === "failed" && (
                        <Button.Root variant="neutral" mode="stroke" size="xxsmall" disabled={busy !== null || !d.canRetry} title={d.retryBlockedReason ?? undefined}
                          onClick={() => void act(`retry-${d.id}`, () => socialApi(`dispatches/${d.id}/retry`, { body: {} }))}>
                          {busy === `retry-${d.id}` ? "Retrying…" : "Retry"}
                        </Button.Root>
                      )}
                      {["waiting_approval", "scheduled", "failed"].includes(d.status) && (
                        <Button.Root variant="error" mode="ghost" size="xxsmall" disabled={busy !== null}
                          onClick={() => void act(`cancel-${d.id}`, () => socialApi(`dispatches/${d.id}/cancel`, { body: {} }))}>
                          Cancel
                        </Button.Root>
                      )}
                    </div>
                    {d.status === "failed" && !d.canRetry && d.retryBlockedReason && <p className="mt-1 text-right text-text-soft-400">{d.retryBlockedReason}</p>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

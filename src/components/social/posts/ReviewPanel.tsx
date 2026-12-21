"use client";

import { useState } from "react";
import Link from "next/link";
import * as Button from "@/components/alignui/button";
import { useDialogs } from "@/components/DialogProvider";
import { Callout } from "@/components/settings/SettingsKit";
import { PLATFORMS, type PostView, type ReviewAction, type SocialAccountView } from "@/lib/social/contract";
import { cn } from "@/utils/cn";
import { accountLabel, PlatformIcon, Pill, socialApi, when } from "../kit";

/**
 * Where the post goes (accounts per target platform) and the decision:
 * Approve, Request changes, Reject. Approval is bound to the content shown.
 */
export function ReviewPanel({ post, accounts, writesEnabled, onChange }: {
  post: PostView; accounts: SocialAccountView[]; writesEnabled: boolean; onChange: (post: PostView) => void;
}) {
  const dialogs = useDialogs();
  const usable = accounts.filter((a) => a.status !== "disconnected");
  const [selected, setSelected] = useState<Set<string>>(() => {
    const current = post.dispatches.filter((d) => d.status !== "cancelled").map((d) => d.accountId);
    if (current.length) return new Set(current);
    return new Set(usable.filter((a) => a.isDefault && post.targets.includes(a.platform) && !PLATFORMS[a.platform].publishUnavailable).map((a) => a.id));
  });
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

  const toggle = (id: string, on: boolean) => setSelected((s) => {
    const next = new Set(s);
    if (on) next.add(id); else next.delete(id);
    return next;
  });
  const needsFeedback = !feedback.trim();

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <section className="flex flex-col gap-2">
        <h4 className="text-label-sm text-text-strong-950">Publish to</h4>
        {post.targets.length === 0 ? (
          <p className="text-paragraph-xs text-text-sub-600">No platform content on this row.</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {post.targets.map((platform) => {
              const list = usable.filter((a) => a.platform === platform);
              const unavailable = PLATFORMS[platform].publishUnavailable;
              if (unavailable || list.length === 0) {
                return (
                  <li key={platform} className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-paragraph-xs text-text-soft-400 ring-1 ring-inset ring-stroke-soft-200">
                    <PlatformIcon platform={platform} className="opacity-60" />
                    <span>{PLATFORMS[platform].label}:</span>
                    {unavailable ? "unavailable for publishing" : <Link href="/settings/social-media" className="relative text-text-sub-600 underline underline-offset-2 after:absolute after:inset-x-0 after:-inset-y-1 after:content-['']">connect an account</Link>}
                  </li>
                );
              }
              return list.map((account) => {
                const on = selected.has(account.id);
                return (
                  <li key={account.id}>
                    <label
                      title={`Zernio account ${account.zernioAccountId}`}
                      className={cn(
                        "flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-paragraph-sm ring-1 ring-inset transition-colors",
                        "has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-primary-base",
                        on ? "bg-bg-weak-50 text-text-strong-950 ring-stroke-sub-300" : "text-text-sub-600 ring-stroke-soft-200 hover:bg-bg-weak-50",
                      )}
                    >
                      <input type="checkbox" className="size-4 accent-[var(--primary-base,#335CFF)]" checked={on} onChange={(e) => toggle(account.id, e.target.checked)} />
                      <PlatformIcon platform={platform} />
                      <span className="min-w-0 flex-1 truncate">{accountLabel(account)}</span>
                      {account.isDefault && <span className="text-paragraph-xs text-text-soft-400">default</span>}
                      {account.status !== "active" && <Pill tone="warning">{account.status.replace("_", " ")}</Pill>}
                    </label>
                  </li>
                );
              });
            })}
          </ul>
        )}
      </section>

      <section className="flex flex-col gap-2">
        <label htmlFor={`feedback-${post.recordId}`} className="text-label-sm text-text-strong-950">
          Feedback <span className="text-paragraph-xs font-normal text-text-soft-400">needed to request changes or reject</span>
        </label>
        <textarea
          id={`feedback-${post.recordId}`}
          placeholder="What should the writer change?"
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
          rows={2}
          maxLength={2000}
          className="w-full resize-y rounded-lg bg-bg-white-0 px-3 py-2 text-paragraph-sm text-text-strong-950 ring-1 ring-inset ring-stroke-soft-200 placeholder:text-text-soft-400 focus:outline-none focus:ring-2 focus:ring-primary-base"
        />
      </section>

      {error && <Callout tone="error">{error}</Callout>}
      <div className="flex flex-wrap items-center gap-2">
        <Button.Root variant="primary" mode="filled" size="small" disabled={!writesEnabled || busy !== null || selected.size === 0}
          title={selected.size === 0 ? "Choose at least one account" : undefined} onClick={() => void review("approve")}>
          {busy === "approve" ? "Approving…" : post.review.status === "approved" ? "Update approval" : `Approve${selected.size > 1 ? ` · ${selected.size}` : ""}`}
        </Button.Root>
        <Button.Root variant="neutral" mode="stroke" size="small" disabled={!writesEnabled || busy !== null || needsFeedback} onClick={() => void review("request_changes")}>
          {busy === "request_changes" ? "Saving…" : "Request changes"}
        </Button.Root>
        <Button.Root variant="error" mode="ghost" size="small" disabled={!writesEnabled || busy !== null || needsFeedback} onClick={() => void review("reject")}>
          {busy === "reject" ? "Saving…" : "Reject"}
        </Button.Root>
      </div>
      <p className="text-paragraph-xs text-text-soft-400">
        Approval covers exactly this content; editing the row in Baserow withdraws it.
        {post.review.reviewedAt && ` Last review by ${post.review.reviewerName ?? "someone"}, ${when(post.review.reviewedAt)}.`}
      </p>
    </div>
  );
}

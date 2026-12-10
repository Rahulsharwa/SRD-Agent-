"use client";

import { useState } from "react";
import { RiExternalLinkLine } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import { useDialogs } from "@/components/DialogProvider";
import { Callout } from "@/components/settings/SettingsKit";
import { PLATFORMS, type DispatchView, type SocialAccountView } from "@/lib/social/contract";
import { accountLabel, DispatchStatusPill, inZone, NativeSelect, PlatformIcon, socialApi, when } from "../kit";

/** One line per platform + account: status, when, result, and the actions that status allows. Stacks on a phone. */
export function DispatchList({ dispatches, accounts, timeZone, onReload }: {
  dispatches: DispatchView[]; accounts: SocialAccountView[]; timeZone: string; onReload: () => Promise<void>;
}) {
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
    <section className="flex flex-col gap-2">
      <h4 className="text-label-sm text-text-strong-950">Publishing</h4>
      {error && <Callout tone="error">{error}</Callout>}
      <ul className="divide-y divide-stroke-soft-200 rounded-xl ring-1 ring-inset ring-stroke-soft-200">
        {dispatches.map((d) => {
          const others = accounts.filter((a) => a.platform === d.platform && a.status !== "disconnected");
          const canChange = ["waiting_approval", "scheduled"].includes(d.status) && others.length > 1;
          const cancellable = ["waiting_approval", "scheduled", "failed"].includes(d.status);
          return (
            <li key={d.id} className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:gap-4">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <PlatformIcon platform={d.platform} />
                {canChange ? (
                  <NativeSelect
                    aria-label={`${PLATFORMS[d.platform].label} account`}
                    value={d.accountId}
                    disabled={busy !== null}
                    className="h-7 max-w-[12rem] text-paragraph-xs"
                    onChange={(e) => void act(`acct-${d.id}`, () => socialApi(`dispatches/${d.id}/account`, { method: "PUT", body: { accountId: e.target.value } }))}
                  >
                    {others.map((a) => <option key={a.id} value={a.id}>{accountLabel(a)}</option>)}
                  </NativeSelect>
                ) : (
                  <span className="truncate text-paragraph-sm text-text-strong-950" title={`Zernio account ${d.zernioAccountId}`}>{d.accountLabel}</span>
                )}
                <DispatchStatusPill status={d.status} />
              </div>

              <div className="min-w-0 text-paragraph-xs sm:w-56 sm:text-right">
                {d.status === "published" ? (
                  <span className="inline-flex flex-wrap items-center gap-x-2 sm:justify-end">
                    <span className="text-text-sub-600">{when(d.publishedAt)}</span>
                    {d.postUrl && (
                      <a href={d.postUrl} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-primary-base hover:underline">
                        View <RiExternalLinkLine className="size-3" aria-hidden />
                      </a>
                    )}
                  </span>
                ) : d.lastError ? (
                  <span className="break-words text-error-base" title={d.zernioPostId ? `Zernio post ${d.zernioPostId}` : undefined}>{d.lastError}</span>
                ) : d.scheduledFor ? (
                  <span className="tabular-nums text-text-sub-600">{inZone(d.scheduledFor, timeZone)}</span>
                ) : d.lastAttemptAt ? (
                  <span className="text-text-sub-600">Last attempt {when(d.lastAttemptAt)}</span>
                ) : (
                  <span className="text-text-soft-400">Not scheduled</span>
                )}
                {d.retryCount > 0 && <span className="block text-text-soft-400">{d.retryCount} retr{d.retryCount === 1 ? "y" : "ies"}</span>}
                {d.status === "failed" && !d.canRetry && d.retryBlockedReason && <span className="block text-text-soft-400">{d.retryBlockedReason}</span>}
              </div>

              {(d.status === "scheduled" || d.status === "failed" || cancellable) && (
                <div className="flex shrink-0 gap-1 sm:justify-end">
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
                  {cancellable && (
                    <Button.Root variant="error" mode="ghost" size="xxsmall" disabled={busy !== null}
                      onClick={() => void act(`cancel-${d.id}`, () => socialApi(`dispatches/${d.id}/cancel`, { body: {} }))}>
                      Cancel
                    </Button.Root>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

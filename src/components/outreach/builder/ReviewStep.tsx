"use client";

import { useState } from "react";
import Link from "next/link";
import { RiArrowLeftLine, RiCheckboxCircleFill, RiErrorWarningFill, RiPauseCircleLine, RiPlayCircleLine, RiRefreshLine, RiRocketLine, RiShieldCheckLine } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import * as Button from "@/components/alignui/button";
import { InlineError } from "@/components/system/InlineError";
import { useResource } from "@/components/system/useResource";
import { toast } from "@/components/system/toast";
import { useDialogs } from "@/components/DialogProvider";
import { cn } from "@/utils/cn";
import type { BuilderStepId } from "./CampaignBuilder";
import type { BuilderCampaign } from "./SetupStep";
import { api, ApiError, HOLD_LABEL, type HoldReason, type Review, type Strategy } from "./api";

type Fix = { step: BuilderStepId } | { href: string };
/**
 * Where each server blocker is fixed, with a button that names the fix.
 * Blockers are the launch gate's own words (review.ts), matched by topic.
 */
function fixFor(blocker: string): { group: string; fix: Fix | null; label: string } {
  const text = blocker.toLowerCase();
  if (text.includes("strategy")) return { group: "Strategy", fix: { step: "sequence" }, label: "Approve the strategy" };
  if (text.includes("agent prompts")) return { group: "AI setup", fix: { href: "/agent-workflows" }, label: "Publish agent prompts" };
  if (text.includes("organization intelligence")) return { group: "AI setup", fix: { href: "/settings/organization-intelligence" }, label: "Approve Organization Intelligence" };
  if (text.includes("model")) return { group: "AI setup", fix: { href: "/settings/agent-models" }, label: "Choose AI models" };
  if (text.includes("budget")) return { group: "AI setup", fix: { href: "/settings/api-usage" }, label: "Raise the usage limit" };
  if (text.includes("approved")) return { group: "Recipients", fix: { step: "preview" }, label: "Approve emails" };
  if (text.includes("permission")) return { group: "Recipients", fix: { step: "audience" }, label: "Record permission" };
  if (text.includes("recipients")) return { group: "Recipients", fix: { step: "audience" }, label: "Open the audience" };
  if (text.includes("google workspace")) return { group: "Sending", fix: { href: "/settings/email-connection" }, label: "Connect Google Workspace" };
  if (text.includes("emailit")) return { group: "Sending", fix: { href: "/settings/email-providers" }, label: "Verify Emailit" };
  if (text.includes("sender") || text.includes("mailbox")) return { group: "Sending", fix: { step: "setup" }, label: "Choose a sender" };
  // Set where the app is deployed, not on any page here.
  if (text.includes("https")) return { group: "Sending", fix: null, label: "" };
  return { group: "Other", fix: null, label: "" };
}
const money = (value: number) => `$${value < 1 ? value.toFixed(3) : value.toFixed(2)}`;

/**
 * Readiness and launch (ADR-005 §8.6): the server's launch gate, grouped
 * with a fix link for each blocker, the recipient funnel, emails and holds,
 * the send forecast and AI cost. Launch re-runs the same gate on the server.
 */
export function ReviewStep({ campaign, strategy, canEdit, dirty, onGo, onLaunched }: {
  campaign: BuilderCampaign; strategy: Strategy; canEdit: boolean; dirty: boolean; onGo: (step: BuilderStepId) => void; onLaunched: (status: string) => void;
}) {
  const dialogs = useDialogs();
  const { data: review, loading, refreshing, error, reload } = useResource<Review>(`/api/outreach/campaigns/${campaign.id}/intelligence?review=1&s=${campaign.status}`);
  const [working, setWorking] = useState(false);
  const active = campaign.status === "active";
  // V2 campaigns start from "Approve and start sending" (Preview); Review says the same.
  const startLabel = strategy.context ? "Start sending" : "Launch campaign";

  async function setStatus(status: "active" | "paused") {
    if (status === "active") {
      const ok = await dialogs.confirm({
        title: campaign.status === "paused" ? `Resume ${campaign.name}?` : `${startLabel} — ${campaign.name}?`,
        description: `${review?.ready.toLocaleString("en-US") ?? "The ready"} recipients enter the send queue. ${strategy.mode === "manual"
          ? "Only approved emails are sent." : "Each email is written just before it sends; anything uncertain waits for review."} Replies, unsubscribes and bounces stop a lead's sequence.`,
        confirmLabel: campaign.status === "paused" ? "Resume" : startLabel,
      });
      if (!ok) return;
    }
    setWorking(true);
    try {
      await api(`/api/outreach/campaigns/${campaign.id}`, { method: "PATCH", body: { status } });
      toast.success(status === "active" ? "Campaign is live" : "Campaign paused", { description: status === "active" ? "Sending follows each mailbox's working hours." : "No more emails send until you resume." });
      onLaunched(status);
    } catch (cause) {
      toast.error(status === "active" ? "Launch blocked" : "Could not pause", { description: cause instanceof ApiError ? cause.message : undefined });
      reload();
    } finally { setWorking(false); }
  }

  if (error) return <InlineError onRetry={reload}>{error}</InlineError>;
  if (!review) return <ReviewSkeleton />;

  const groups = new Map<string, { blocker: string; fix: Fix | null; label: string }[]>();
  for (const blocker of review.blockers) {
    const { group, ...rest } = fixFor(blocker);
    groups.set(group, [...(groups.get(group) ?? []), { blocker, ...rest }]);
  }
  const blocked = review.blockers.length > 0 || dirty;
  const excluded = Object.entries(review.exclusions).filter(([, count]) => count > 0);
  const holds = Object.entries(review.holds) as [HoldReason, number][];

  return (
    <div className={cn("space-y-4", refreshing && "opacity-70 transition-opacity")} aria-busy={loading || refreshing || undefined}>
      <section className="rounded-2xl bg-bg-white-0 p-5 ring-1 ring-inset ring-stroke-soft-200">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-title-h6 text-text-strong-950">{active ? "Campaign is sending" : blocked ? `Fix these before you ${strategy.context ? "start sending" : "launch"}` : `Ready to ${strategy.context ? "start sending" : "launch"}`}</h2>
            <p className="mt-0.5 text-paragraph-sm text-text-sub-600">Strategy v{review.revision} · {review.mode === "manual" ? "every email approved by a person" : "written and sent automatically"}</p>
          </div>
          <Button.Root size="xsmall" variant="neutral" mode="ghost" onClick={reload} disabled={refreshing}><Button.Icon as={RiRefreshLine} /> Re-check</Button.Root>
        </div>
        <ul className="mt-4 space-y-2">
          {dirty && <Check ok={false} text="You have unapproved strategy changes." action={<Button.Root size="xxsmall" variant="neutral" mode="stroke" onClick={() => onGo("sequence")}>Approve them</Button.Root>} />}
          {[...groups].map(([group, items]) => items.map((item) => (
            <Check key={item.blocker} ok={false} text={item.blocker} group={group} action={item.fix && ("step" in item.fix
              ? <Button.Root size="xxsmall" variant="neutral" mode="stroke" onClick={() => onGo((item.fix as { step: BuilderStepId }).step)}>{item.label}</Button.Root>
              : <Button.Root size="xxsmall" variant="neutral" mode="stroke" asChild><Link href={item.fix.href}>{item.label}</Link></Button.Root>)} />
          )))}
          {!blocked && <Check ok text="Strategy approved, AI agents ready, senders connected and recipients ready." />}
        </ul>
      </section>

      <div className="grid gap-4 md:grid-cols-2">
        <section aria-label="Recipients" className="rounded-2xl bg-bg-white-0 p-5 ring-1 ring-inset ring-stroke-soft-200">
          <h3 className="text-label-md text-text-strong-950">Recipients</h3>
          <dl className="mt-3 space-y-1.5 text-paragraph-sm">
            <Row label="In this campaign" value={review.total} />
            {excluded.map(([key, count]) => <Row key={key} label={EXCLUSION[key] ?? key} value={-count} muted />)}
            <Row label={review.mode === "manual" ? "Ready (approved email)" : "Ready to send"} value={review.ready} strong />
          </dl>
          {review.mode === "automatic" && review.review > 0 && (
            <p className="mt-2 rounded-lg bg-warning-lighter px-3 py-2 text-paragraph-xs text-warning-dark">
              {review.estimated ? "About " : ""}{review.review.toLocaleString("en-US")} of them have no verified research: their emails are written automatically, then wait for a person to approve them on the Preview step.
            </p>
          )}
          {review.estimated && <p className="mt-2 text-paragraph-xs text-text-soft-400">Research checks are estimated from a sample; every email is checked again before it sends.</p>}
          {holds.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-1.5">{holds.map(([reason, count]) => <Badge.Root key={reason} size="medium" variant="lighter" color="orange">{count} {HOLD_LABEL[reason].toLowerCase()}</Badge.Root>)}</div>
          )}
        </section>

        <section aria-label="Sending" className="rounded-2xl bg-bg-white-0 p-5 ring-1 ring-inset ring-stroke-soft-200">
          <h3 className="text-label-md text-text-strong-950">Sending</h3>
          <dl className="mt-3 space-y-1.5 text-paragraph-sm">
            <Row label="Emails in the sequence" value={review.forecast.emails} />
            <Row label="Daily capacity" value={review.forecast.perDay} suffix="/day" />
            <div className="flex justify-between gap-3"><dt className="text-text-sub-600">Estimated duration</dt><dd className="tabular-nums text-text-strong-950">{review.forecast.days ? `about ${review.forecast.days} days` : "—"}</dd></div>
          </dl>
          <ul className="mt-3 space-y-1 text-paragraph-xs text-text-sub-600">
            {review.mailboxes.length ? review.mailboxes.map((mailbox) => <li key={mailbox.email} className="flex justify-between gap-2"><span className="truncate">{mailbox.email}</span><span className="shrink-0 tabular-nums">{mailbox.dailySendLimit}/day · {mailbox.workingHours.timezone}</span></li>)
              : <li>No sender selected.</li>}
          </ul>
          <p className="mt-2 text-paragraph-xs text-text-soft-400">Shared mailboxes split their capacity between campaigns.</p>
        </section>

        <section aria-label="AI cost" className="rounded-2xl bg-bg-white-0 p-5 ring-1 ring-inset ring-stroke-soft-200">
          <h3 className="text-label-md text-text-strong-950">AI cost</h3>
          <dl className="mt-3 space-y-1.5 text-paragraph-sm">
            <div className="flex justify-between gap-3"><dt className="text-text-sub-600">Spent so far</dt><dd className="tabular-nums text-text-strong-950">{money(review.usage.cost)} · {review.usage.tokens.toLocaleString("en-US")} tokens</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-text-sub-600">Estimate to finish</dt><dd className="tabular-nums text-text-strong-950">{review.estimate != null ? `≈ ${money(review.estimate)}` : "Model price unknown"}</dd></div>
          </dl>
          <p className="mt-2 text-paragraph-xs text-text-soft-400">Every email is traced with its model, prompt versions and evidence. Workspace budgets still apply.</p>
        </section>

        <section aria-label="Safeguards" className="rounded-2xl bg-bg-white-0 p-5 ring-1 ring-inset ring-stroke-soft-200">
          <h3 className="flex items-center gap-1.5 text-label-md text-text-strong-950"><RiShieldCheckLine className="size-4 text-success-base" aria-hidden="true" /> Safeguards</h3>
          <ul className="mt-3 list-disc space-y-1 pl-4 text-paragraph-xs text-text-sub-600">
            <li>A reply, unsubscribe or bounce stops that lead&apos;s sequence; the Reply agent classifies replies in the inbox.</li>
            <li>Suppressed, unverified and no-permission contacts are never emailed.</li>
            <li>Each email is checked against the current strategy and research right before it sends; outdated ones are held.</li>
            <li>No email is sent from a template. A lead without its own approved email waits.</li>
          </ul>
        </section>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-bg-white-0 p-4 ring-1 ring-inset ring-stroke-soft-200">
        <Button.Root variant="neutral" mode="stroke" onClick={() => onGo("preview")}><Button.Icon as={RiArrowLeftLine} /> Preview</Button.Root>
        {canEdit && (active
          ? <Button.Root variant="neutral" mode="stroke" disabled={working} onClick={() => void setStatus("paused")}><Button.Icon as={RiPauseCircleLine} />{working ? "Pausing…" : "Pause campaign"}</Button.Root>
          : campaign.status !== "completed" && <Button.Root disabled={working || blocked} onClick={() => void setStatus("active")}>
            <Button.Icon as={campaign.status === "paused" ? RiPlayCircleLine : RiRocketLine} />{working ? "Starting…" : campaign.status === "paused" ? "Resume campaign" : startLabel}</Button.Root>)}
      </div>
    </div>
  );
}

const EXCLUSION: Record<string, string> = {
  invalid: "Invalid or unverified email", suppressed: "Unsubscribed or suppressed", permission: "No recorded permission",
  evidence: "Research not usable", approval: "Email not yet approved",
};

function Check({ ok, text, group, action }: { ok: boolean; text: string; group?: string; action?: React.ReactNode }) {
  const Icon = ok ? RiCheckboxCircleFill : RiErrorWarningFill;
  return (
    <li className="flex items-start gap-2.5 rounded-lg bg-bg-weak-50 px-3 py-2">
      <Icon className={cn("mt-0.5 size-4 shrink-0", ok ? "text-success-base" : "text-warning-base")} aria-hidden="true" />
      <span className="min-w-0 flex-1 text-paragraph-sm text-text-strong-950">{group && <span className="mr-1.5 text-label-xs text-text-sub-600">{group}</span>}{text}</span>
      {action}
    </li>
  );
}
function Row({ label, value, suffix = "", muted, strong }: { label: string; value: number; suffix?: string; muted?: boolean; strong?: boolean }) {
  return (
    <div className={cn("flex justify-between gap-3", strong && "border-t border-stroke-soft-200 pt-1.5")}>
      <dt className={muted ? "pl-3 text-text-soft-400" : "text-text-sub-600"}>{label}</dt>
      <dd className={cn("tabular-nums", strong ? "text-label-sm text-text-strong-950" : muted ? "text-text-soft-400" : "text-text-strong-950")}>{value < 0 ? `−${Math.abs(value).toLocaleString("en-US")}` : value.toLocaleString("en-US")}{suffix}</dd>
    </div>
  );
}
function ReviewSkeleton() {
  return (
    <div className="space-y-4" aria-hidden="true">
      <div className="h-40 animate-pulse rounded-2xl bg-bg-weak-50" />
      <div className="grid gap-4 md:grid-cols-2">{[0, 1, 2, 3].map((index) => <div key={index} className="h-40 animate-pulse rounded-2xl bg-bg-weak-50" />)}</div>
    </div>
  );
}

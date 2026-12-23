"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { RiArrowRightLine, RiCheckboxCircleLine, RiMailLine, RiShieldCheckLine } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import * as Checkbox from "@/components/alignui/checkbox";
import * as Input from "@/components/alignui/input";
import { CampaignPrioritySelect } from "@/components/page/CampaignPriority";
import { toast } from "@/components/system/toast";
import { cn } from "@/utils/cn";
import type { CampaignPriority } from "@/lib/campaigns/priority";
import { api, ApiError, type Strategy } from "./api";

export type BuilderCampaign = { id: string; name: string; status: string; priority: CampaignPriority; emailitMailboxId: string | null; mailboxIds: string[] | null };
export type SenderOption = { id: string; email: string; provider: "gmail" | "emailit"; status: string; dailySendLimit: number };

/** Mode cards shared by the create page and the builder's Setup step. */
export function ModeChoice({ mode, onMode, disabled }: { mode: Strategy["mode"]; onMode: (mode: Strategy["mode"]) => void; disabled?: boolean }) {
  const options = [
    { id: "manual" as const, icon: RiCheckboxCircleLine, title: "Approve every email", text: "Each email is written for its lead when it is due and sends only after a person approves it." },
    { id: "automatic" as const, icon: RiShieldCheckLine, title: "Write and send automatically", text: "Each email is written for its lead when it is due and sends without a per-email approval. Failures retry, then wait for review." },
  ];
  return (
    <div role="radiogroup" aria-label="Approval" className="grid gap-2 sm:grid-cols-2">
      {options.map((option) => (
        <button key={option.id} type="button" role="radio" aria-checked={mode === option.id} disabled={disabled} onClick={() => onMode(option.id)}
          className={cn("flex items-start gap-3 rounded-xl p-3 text-left outline-none ring-1 ring-inset transition-colors duration-(--duration-fast) focus-visible:ring-2 focus-visible:ring-primary-base disabled:cursor-not-allowed disabled:opacity-60",
            mode === option.id ? "bg-primary-alpha-10 ring-primary-base" : "bg-bg-white-0 ring-stroke-soft-200 hover:bg-bg-weak-50")}>
          <option.icon className={cn("mt-0.5 size-5 shrink-0", mode === option.id ? "text-primary-base" : "text-text-soft-400")} aria-hidden="true" />
          <span><span className="block text-label-sm text-text-strong-950">{option.title}</span>
            <span className="mt-0.5 block text-paragraph-xs text-text-sub-600">{option.text}</span></span>
        </button>
      ))}
    </div>
  );
}

export function SetupStep({ campaign, mode, onMode, senders, canEdit, onSaved, onNext }: {
  campaign: BuilderCampaign; mode: Strategy["mode"]; onMode: (mode: Strategy["mode"]) => void; senders: SenderOption[];
  canEdit: boolean; onSaved: (campaign: BuilderCampaign) => void; onNext: () => void;
}) {
  const [name, setName] = useState(campaign.name);
  const [saving, setSaving] = useState(false);
  const latest = useRef(campaign);
  useEffect(() => { latest.current = campaign; }, [campaign]);

  async function patch(change: Partial<Pick<BuilderCampaign, "name" | "priority" | "mailboxIds">>) {
    setSaving(true);
    try {
      await api(`/api/outreach/campaigns/${campaign.id}`, { method: "PATCH", body: change });
      onSaved({ ...latest.current, ...change });
    } catch (error) {
      toast.error("Could not save the campaign", { description: error instanceof ApiError ? error.message : undefined });
    } finally { setSaving(false); }
  }
  // Name autosaves after typing stops.
  useEffect(() => {
    if (!canEdit || !name.trim() || name.trim() === latest.current.name) return;
    const timer = setTimeout(() => void patch({ name: name.trim() }), 800);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, canEdit]);

  const emailitSenders = senders.filter((sender) => sender.provider === "emailit");
  const pool = senders.filter((sender) => sender.provider === "gmail");
  const chosen = new Set(campaign.mailboxIds ?? pool.map((sender) => sender.id));
  function toggleSender(id: string, on: boolean) {
    const next = new Set(chosen);
    if (on) next.add(id); else next.delete(id);
    void patch({ mailboxIds: next.size === pool.length ? null : [...next] });
  }
  /** Emailit sender id, or null for the Google Workspace pool (PUT …/emailit, the same call the campaign page makes). */
  async function chooseProvider(mailboxId: string | null) {
    if (mailboxId === campaign.emailitMailboxId) return;
    setSaving(true);
    try {
      await api(`/api/outreach/campaigns/${campaign.id}/emailit`, { method: "PUT", body: { action: "provider", mailboxId } });
      onSaved({ ...latest.current, emailitMailboxId: mailboxId });
    } catch (error) {
      toast.error("Could not change the sender", { description: error instanceof ApiError ? error.message : undefined });
    } finally { setSaving(false); }
  }
  const providerOptions = [
    ...emailitSenders.map((sender) => ({ id: sender.id as string | null, title: `Emailit · ${sender.email}`,
      text: sender.status === "connected" ? `${sender.dailySendLimit}/day · replies, bounces and complaints arrive by Emailit's webhook` : `Not verified yet (${sender.status})` })),
    ...(pool.length ? [{ id: null as string | null, title: "Google Workspace", text: `${pool.length} mailbox${pool.length === 1 ? "" : "es"} · sends rotate between the ones you select` }] : []),
  ];
  const current = campaign.emailitMailboxId ?? (pool.length ? null : undefined);

  return (
    <div className="space-y-5">
      <section className="rounded-2xl bg-bg-white-0 p-5 ring-1 ring-inset ring-stroke-soft-200">
        <h2 className="text-label-md text-text-strong-950">Campaign</h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-[minmax(0,1fr)_200px]">
          <div>
            <label htmlFor="builder-name" className="mb-1.5 block text-label-sm text-text-strong-950">Name</label>
            <Input.Root hasError={!name.trim()}>
              <Input.Wrapper>
                <Input.Input id="builder-name" value={name} disabled={!canEdit} onChange={(event) => setName(event.target.value)} placeholder="e.g. Q1 operations leaders" />
              </Input.Wrapper>
            </Input.Root>
            {!name.trim() && <p className="mt-1 text-paragraph-xs text-error-base">Name is required.</p>}
          </div>
          <CampaignPrioritySelect value={campaign.priority} onChange={(priority) => void patch({ priority })} />
        </div>
      </section>

      <section className="rounded-2xl bg-bg-white-0 p-5 ring-1 ring-inset ring-stroke-soft-200">
        <h2 className="text-label-md text-text-strong-950">Approval</h2>
        <p className="mt-1 text-paragraph-sm text-text-sub-600">Either way, every email is personalized for its lead. There is no template fallback.</p>
        <div className="mt-4"><ModeChoice mode={mode} onMode={onMode} disabled={!canEdit} /></div>
        <p className="mt-2 text-paragraph-xs text-text-soft-400">Saved with the strategy once the brief and sequence are complete.</p>
      </section>

      <section className="rounded-2xl bg-bg-white-0 p-5 ring-1 ring-inset ring-stroke-soft-200">
        <h2 className="text-label-md text-text-strong-950">Senders</h2>
        {providerOptions.length ? (
          <div role="radiogroup" aria-label="Send through" className="mt-3 grid gap-2 sm:grid-cols-2">
            {providerOptions.map((option) => (
              <button key={option.id ?? "gmail"} type="button" role="radio" aria-checked={current === option.id} disabled={!canEdit || saving}
                onClick={() => void chooseProvider(option.id)}
                className={cn("flex items-start gap-3 rounded-xl p-3 text-left outline-none ring-1 ring-inset transition-colors duration-(--duration-fast) focus-visible:ring-2 focus-visible:ring-primary-base disabled:cursor-not-allowed disabled:opacity-60",
                  current === option.id ? "bg-primary-alpha-10 ring-primary-base" : "bg-bg-white-0 ring-stroke-soft-200 hover:bg-bg-weak-50")}>
                <RiMailLine className={cn("mt-0.5 size-5 shrink-0", current === option.id ? "text-primary-base" : "text-text-soft-400")} aria-hidden="true" />
                <span className="min-w-0"><span className="block truncate text-label-sm text-text-strong-950">{option.title}</span>
                  <span className="mt-0.5 block text-paragraph-xs text-text-sub-600">{option.text}</span></span>
              </button>
            ))}
          </div>
        ) : (
          <p className="mt-2 text-paragraph-sm text-text-sub-600">No sender is connected. <Link className="text-primary-base underline underline-offset-2" href="/outreach/emailit">Connect Emailit</Link> or <Link className="text-primary-base underline underline-offset-2" href="/settings/email-accounts">a Google Workspace mailbox</Link> before launch.</p>
        )}
        {current === undefined && providerOptions.length > 0 && <p className="mt-2 text-paragraph-xs text-warning-dark">Choose how this campaign sends.</p>}
        {current === null && pool.length > 0 && (
          <fieldset className="mt-3 space-y-1" disabled={!canEdit || saving}>
            <legend className="mb-1 text-label-xs text-text-sub-600">Google Workspace mailboxes this campaign may send from</legend>
            {pool.map((sender) => (
              <label key={sender.id} className="flex items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-bg-weak-50">
                <Checkbox.Root checked={chosen.has(sender.id)} disabled={chosen.has(sender.id) && chosen.size === 1}
                  onCheckedChange={(checked) => toggleSender(sender.id, checked === true)} />
                <span className="min-w-0 flex-1 truncate text-paragraph-sm text-text-strong-950">{sender.email}</span>
                <span className="text-paragraph-xs tabular-nums text-text-sub-600">{sender.status === "connected" ? `${sender.dailySendLimit}/day` : sender.status}</span>
              </label>
            ))}
          </fieldset>
        )}
      </section>

      <div className="flex justify-end">
        <Button.Root onClick={onNext} disabled={!name.trim()}>Choose audience <Button.Icon as={RiArrowRightLine} /></Button.Root>
      </div>
    </div>
  );
}

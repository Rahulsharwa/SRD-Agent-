"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { RiArrowRightLine } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import * as Input from "@/components/alignui/input";
import * as Select from "@/components/alignui/select";
import { CampaignPrioritySelect } from "@/components/page/CampaignPriority";
import { PageHeader } from "@/components/page/PageHeader";
import { InlineError } from "@/components/system/InlineError";
import { DEFAULT_CAMPAIGN_PRIORITY, type CampaignPriority } from "@/lib/campaigns/priority";
import { api, ApiError, type Strategy } from "./api";
import { ModeChoice } from "./SetupStep";
import { CampaignContextFields, ContextSummary, contextError } from "./CampaignContextFields";
import { defaultContext, type CampaignContext } from "@/lib/outreach/v2/context";

export type EmailitChoice = { id: string; name: string; email: string; ready: boolean };
const POOL = "pool";

/**
 * Creating an email campaign (ADR-005, D2): every new campaign is AI-personalized.
 * Only what is needed to start is asked here; the builder takes it from the audience on.
 */
export function NewCampaignForm({ emailit, defaultSender, canManageConnections, offerings, timezone }: {
  emailit: EmailitChoice[]; defaultSender: string; canManageConnections: boolean; offerings: string[]; timezone: string;
}) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [priority, setPriority] = useState<CampaignPriority>(DEFAULT_CAMPAIGN_PRIORITY);
  const [sender, setSender] = useState(defaultSender || POOL);
  const [mode, setMode] = useState<Strategy["mode"]>("manual");
  // Corporate, Event or Occasion (V2, the default) — or the classic AI campaign, kept as it was.
  const [classic, setClassic] = useState(false);
  const [context, setContext] = useState<CampaignContext>(() => ({ ...defaultContext("corporate", timezone), primaryOffering: offerings.length === 1 ? offerings[0]! : "" }));
  const [now] = useState(() => new Date());
  const invalid = classic ? null : contextError(context);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function create(event: React.FormEvent) {
    event.preventDefault();
    if (!name.trim() || invalid) return;
    setSaving(true); setError(null);
    try {
      const { campaign } = await api<{ campaign: { id: string } }>("/api/outreach/campaigns", {
        body: { name: name.trim(), priority, mode, ...(sender !== POOL ? { emailitMailboxId: sender } : {}), ...(classic ? {} : { context }) } });
      router.push(`/outreach/campaigns/${campaign.id}/build?step=audience`);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : "Could not create the campaign.");
      setSaving(false);
    }
  }

  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader back={{ href: "/outreach/campaigns", label: "Campaigns" }} title="New AI campaign"
        description="Every lead gets a researched, personalized subject and email for each step. Next you choose the audience; the AI suggests the strategy." />
      <form onSubmit={(event) => void create(event)} className="mt-6 space-y-5 rounded-2xl bg-bg-white-0 p-5 ring-1 ring-inset ring-stroke-soft-200">
        <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_200px]">
          <div>
            <label htmlFor="new-campaign-name" className="mb-1.5 block text-label-sm text-text-strong-950">Name</label>
            <Input.Root>
              <Input.Wrapper><Input.Input id="new-campaign-name" autoFocus required maxLength={200} value={name} onChange={(event) => setName(event.target.value)} placeholder="e.g. Q1 operations leaders" /></Input.Wrapper>
            </Input.Root>
          </div>
          <CampaignPrioritySelect value={priority} onChange={setPriority} />
        </div>
        {classic ? (
          <p className="rounded-xl bg-bg-weak-50 px-3 py-2 text-paragraph-sm text-text-sub-600">
            A classic AI campaign: a sequence of up to eight steps that you design in the builder.{" "}
            <button type="button" className="text-primary-base underline underline-offset-2" onClick={() => setClassic(false)}>Choose a campaign type instead</button>
          </p>
        ) : (
          <>
            <CampaignContextFields value={context} onChange={setContext} offerings={offerings} idPrefix="new-campaign" campaignName={name} />
            <ContextSummary context={context} name={name.trim()} now={now} />
            <p className="text-paragraph-xs text-text-sub-600">
              Five emails: a researched first touch and four follow-ups.{" "}
              <button type="button" className="text-primary-base underline underline-offset-2" onClick={() => setClassic(true)}>Use a classic AI campaign instead</button>
            </p>
          </>
        )}
        <div>
          <label htmlFor="new-campaign-sender" className="mb-1.5 block text-label-sm text-text-strong-950">Send from</label>
          <Select.Root value={sender} onValueChange={setSender}>
            <Select.Trigger id="new-campaign-sender"><Select.Value /></Select.Trigger>
            <Select.Content>
              <Select.Item value={POOL}>Google Workspace mailboxes</Select.Item>
              {emailit.map((item) => <Select.Item key={item.id} value={item.id} disabled={!item.ready}>Emailit · {item.name} ({item.email}){item.ready ? "" : " · not verified"}</Select.Item>)}
            </Select.Content>
          </Select.Root>
          <p className="mt-1 text-paragraph-xs text-text-sub-600">You can pick individual mailboxes in the builder.{canManageConnections && <> <Link className="text-primary-base underline underline-offset-2" href="/settings/email-accounts">Manage senders</Link></>}</p>
        </div>
        <div>
          <p className="mb-1.5 text-label-sm text-text-strong-950">Approval</p>
          <ModeChoice mode={mode} onMode={setMode} />
        </div>
        {error && <InlineError>{error}</InlineError>}
        {!error && invalid && name.trim() && <p className="text-paragraph-xs text-text-sub-600" role="status">{invalid}</p>}
        <div className="flex justify-end gap-2">
          <Button.Root variant="neutral" mode="stroke" asChild><Link href="/outreach/campaigns">Cancel</Link></Button.Root>
          <Button.Root type="submit" disabled={saving || !name.trim() || Boolean(invalid)}>{saving ? "Creating…" : "Create and choose audience"}<Button.Icon as={RiArrowRightLine} /></Button.Root>
        </div>
      </form>
    </div>
  );
}

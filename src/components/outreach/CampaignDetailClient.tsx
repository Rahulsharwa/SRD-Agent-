"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  RiBarChart2Line,
  RiListOrdered2,
  RiMailLine,
  RiPauseCircleLine,
  RiPlayCircleLine,
  RiSparkling2Line,
  RiTeamLine,
} from "@remixicon/react";

import * as Badge from "@/components/alignui/badge";
import * as Button from "@/components/alignui/button";
import { PageContainer, PageHeader } from "@/components/page/PageHeader";
import { PageTabs } from "@/components/page/PageTabs";
import { CampaignPriorityBadge, CampaignPrioritySelect } from "@/components/page/CampaignPriority";
import { campaignPriorityOf, type CampaignPriority } from "@/lib/campaigns/priority";
import { KpiCell, KpiStrip } from "@/components/analytics/kit/KpiStrip";
import AnalyticsTab from "./AnalyticsTab";
import LeadsTab from "./LeadsTab";
import { CampaignConfiguration } from "./emailit/CampaignConfiguration";
import SequenceTab from "./SequenceTab";
import CampaignMailboxesTab, { type OtherCampaign } from "./CampaignMailboxesTab";
import type { outreachCampaigns, mailboxes } from "@/lib/outreach/schema";
import type { LeadPage, DailySends, CampaignPulse } from "@/lib/outreach/campaigns";

type Campaign = typeof outreachCampaigns.$inferSelect;
type Mailbox = typeof mailboxes.$inferSelect;
type Stats = {
  totalLeads: number;
  pending: number;
  inSequence: number;
  replied: number;
  completed: number;
  bounced: number;
  suppressed: number;
  emailsSent: number;
  emailsScheduled: number;
  emailsFailed: number;
  emailsTotal: number;
  contacted: number;
};
type StepBreakdown = { stepNumber: number; sent: number }[];

const STATUS_COLOR: Record<string, React.ComponentProps<typeof Badge.Root>["color"]> = {
  active: "green",
  paused: "orange",
  draft: "gray",
  completed: "purple",
};
const STATUS_LABEL: Record<string, string> = {
  active: "Active",
  paused: "Paused",
  draft: "Draft",
  completed: "Completed",
};

type TabId = "analytics" | "leads" | "sequence" | "mailboxes";

function createdAt(date: string | Date | null): string {
  if (!date) return "—";
  const d = typeof date === "string" ? new Date(date) : date;
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

/** "In 13m" / "In 2h" / "Due now" — the countdown to the next queued send of an active campaign. */
function untilNext(date: Date | string | null): string {
  if (!date) return "Nothing queued";
  const d = typeof date === "string" ? new Date(date) : date;
  const mins = Math.round((d.getTime() - Date.now()) / 60000);
  if (mins <= 0) return "Due now";
  if (mins < 60) return `In ${mins}m`;
  if (mins < 60 * 24) return `In ${Math.round(mins / 60)}h`;
  return `In ${Math.round(mins / (60 * 24))}d`;
}

export default function CampaignDetailClient({
  campaign,
  stats,
  mailboxes,
  leadPage,
  stepBreakdown,
  dailySends,
  pulse,
  otherCampaigns,
  canManageInitialOutreach,
  booking,
}: {
  campaign: Campaign;
  stats: Stats;
  mailboxes: Mailbox[];
  leadPage: LeadPage;
  stepBreakdown: StepBreakdown;
  dailySends: DailySends;
  pulse: CampaignPulse;
  otherCampaigns: OtherCampaign[];
  canManageInitialOutreach: boolean;
  booking?: React.ReactNode;
}) {
  const router = useRouter();
  const [tab, setTab] = useState<TabId>("analytics");
  // The sequence editor stays mounted once opened: unmounting it on a tab
  // switch dropped unsaved edits, and remounting it showed the copy from page
  // load rather than what was last saved.
  const [sequenceOpened, setSequenceOpened] = useState(false);
  if (tab === "sequence" && !sequenceOpened) setSequenceOpened(true);
  const [launching, setLaunching] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);

  // The mailboxes this campaign may send from: all connected, or the chosen ones.
  const connectedMailboxes = mailboxes.filter(
    (m) => m.status === "connected" && (campaign.emailitMailboxId ? m.id === campaign.emailitMailboxId : m.provider === "gmail" && (campaign.mailboxIds === null || campaign.mailboxIds.includes(m.id))),
  );
  const canLaunch =
    (campaign.status === "draft" || campaign.status === "paused") &&
    connectedMailboxes.length > 0 &&
    campaign.sequence.length > 0 &&
    campaign.sequence.every((s, i) => (i === 0 ? s.subject.trim() : true) && s.body.trim()) &&
    leadPage.total > 0;

  async function handleLaunch() {
    setLaunching(true);
    setLaunchError(null);
    try {
      const res = await fetch(`/api/outreach/campaigns/${campaign.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "active" }),
      });
      const data = await res.json();
      if (!res.ok) {
        setLaunchError(data.error ?? "Failed to launch");
        return;
      }
      router.refresh();
    } finally {
      setLaunching(false);
    }
  }

  const [priority, setPriority] = useState<CampaignPriority>(campaignPriorityOf(campaign.priority));
  const [priorityError, setPriorityError] = useState<string | null>(null);
  async function handlePriority(next: CampaignPriority) {
    const previous = priority;
    setPriority(next);
    setPriorityError(null);
    try {
      const res = await fetch(`/api/outreach/campaigns/${campaign.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ priority: next }),
      });
      if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? "Could not change the priority");
      router.refresh();
    } catch (error) {
      setPriority(previous);
      setPriorityError(error instanceof Error ? error.message : "Could not change the priority");
    }
  }

  async function handlePause() {
    await fetch(`/api/outreach/campaigns/${campaign.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "paused" }),
    });
    router.refresh();
  }

  const statusAction =
    campaign.status === "active" ? (
      <Button.Root variant="neutral" mode="stroke" size="small" onClick={handlePause}>
        <Button.Icon as={RiPauseCircleLine} />
        Pause
      </Button.Root>
    ) : campaign.status !== "completed" ? (
      campaign.intelligence ? (
        <Button.Root variant="primary" mode="filled" size="small" asChild>
          <Link href={`/outreach/campaigns/${campaign.id}/build?step=review`}><Button.Icon as={RiPlayCircleLine} />{campaign.status === "paused" ? "Review & resume" : "Review & launch"}</Link>
        </Button.Root>
      ) : (
      <Button.Root
        variant="primary"
        mode="filled"
        size="small"
        onClick={handleLaunch}
        disabled={!canLaunch || launching}
        title={!canLaunch ? "Needs a connected sending mailbox, a complete sequence, and at least one lead" : undefined}
      >
        <Button.Icon as={RiPlayCircleLine} />
        {launching ? "Launching…" : campaign.status === "paused" ? "Resume" : "Launch campaign"}
      </Button.Root>
      )
    ) : null;
  const actions = (
    <div className="flex flex-wrap items-center gap-2">
      {campaign.intelligence && <Button.Root variant="neutral" mode="stroke" size="small" asChild>
        <Link href={`/outreach/campaigns/${campaign.id}/build`}><Button.Icon as={RiSparkling2Line} />Open builder</Link>
      </Button.Root>}
      {canManageInitialOutreach && <Button.Root variant="neutral" mode="stroke" size="small" asChild>
        <Link href={`/settings/initial-outreach?campaign=${campaign.id}`}>Initial outreach settings</Link>
      </Button.Root>}
      <div className="w-40" title="Which campaign the mailboxes work first">
        <CampaignPrioritySelect value={priority} onChange={(next) => void handlePriority(next)} size="small" hideLabel hideHint id="email-campaign-priority" />
      </div>
      {statusAction}
    </div>
  );

  return (
    <PageContainer>
      <PageHeader
        back={{ href: "/outreach/campaigns", label: "Send campaigns" }}
        title={campaign.name}
        badge={
          <span className="flex items-center gap-1.5">
            <Badge.Root size="medium" variant="lighter" color={STATUS_COLOR[campaign.status] ?? "gray"}>
              <Badge.Dot />
              {STATUS_LABEL[campaign.status] ?? campaign.status}
            </Badge.Root>
            <CampaignPriorityBadge priority={priority} />
          </span>
        }
        description={`Created ${createdAt(campaign.createdAt)} · ${campaign.sequence.length} ${campaign.sequence.length === 1 ? "step" : "steps"}`}
        actions={actions}
      />
      {launchError && <p role="alert" className="mt-2 text-paragraph-sm text-error-base">{launchError}</p>}
      {priorityError && <p role="alert" className="mt-2 text-paragraph-sm text-error-base">{priorityError}</p>}

      {canManageInitialOutreach ? (
        <CampaignConfiguration campaignId={campaign.id} updatedAt={campaign.updatedAt?.toISOString()}>{booking}</CampaignConfiguration>
      ) : (
        <p className="mt-3 text-paragraph-sm text-text-sub-600">Email provider · {campaign.emailitMailboxId ? "Emailit" : "Google Workspace"}</p>
      )}

      {/* Today, regardless of tab. */}
      <KpiStrip className="mt-6" columns={4}>
        <KpiCell label="Follow-ups today" value={pulse.followUpsToday.toLocaleString("en-US")} context="Later steps due today" />
        <KpiCell label="New leads reached today" value={pulse.newLeadsReachedToday.toLocaleString("en-US")} context="First emails sent today" />
        <KpiCell label="Sequence steps" value={String(pulse.activeSequences)} context={pulse.activeSequences ? "In this campaign" : "None written yet"} />
        <KpiCell label="Next email" value={campaign.status === "active" ? untilNext(pulse.nextSendAt) : campaign.status === "paused" ? "Paused" : "—"} context={campaign.status === "active" ? "The next queued send" : "Sends run while the campaign is active"} />
      </KpiStrip>

      <PageTabs
        className="mt-6"
        label="Campaign sections"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: "analytics", label: "Analytics", icon: RiBarChart2Line },
          { value: "leads", label: "Leads", icon: RiTeamLine, count: leadPage.total },
          { value: "sequence", label: "Sequence", icon: RiListOrdered2, count: campaign.sequence.length },
          { value: "mailboxes", label: "Mailboxes", icon: RiMailLine, count: connectedMailboxes.length },
        ]}
      />

      <div role="tabpanel" className="mt-6">
        {tab === "analytics" && (
          <AnalyticsTab stats={stats} stepBreakdown={stepBreakdown} dailySends={dailySends} />
        )}
        {tab === "leads" && (
          <LeadsTab emailitConsent={Boolean(campaign.emailitMailboxId || campaign.intelligence) && canManageInitialOutreach} campaignId={campaign.id} initialPage={leadPage} onImported={() => router.refresh()} />
        )}
        {tab === "mailboxes" && (campaign.emailitMailboxId ? (
          <section className="rounded-xl border border-stroke-soft-200 p-4">
            <h2 className="text-label-md">Emailit sender</h2>
            <p className="mt-1 text-paragraph-sm text-text-sub-600">
              {mailboxes.find((mailbox) => mailbox.id === campaign.emailitMailboxId)?.emailAddress ?? "Connection unavailable"}
            </p>
            {canManageInitialOutreach && <Link className="mt-2 inline-block text-label-sm text-primary-base hover:underline" href="/outreach/emailit">Manage Emailit connection</Link>}
          </section>
        ) : (
          <CampaignMailboxesTab
            campaignId={campaign.id}
            mailboxIds={campaign.mailboxIds}
            mailboxes={mailboxes.filter((mailbox) => mailbox.provider === "gmail")}
            otherCampaigns={otherCampaigns}
            onSaved={() => router.refresh()}
          />
        ))}
        {tab === "sequence" && campaign.intelligence && (
          <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-bg-white-0 p-5 ring-1 ring-inset ring-stroke-soft-200">
            <div>
              <h2 className="text-label-md text-text-strong-950">AI-personalized sequence · {campaign.intelligence.steps.length} {campaign.intelligence.steps.length === 1 ? "step" : "steps"}</h2>
              <p className="mt-0.5 text-paragraph-sm text-text-sub-600">Strategy v{campaign.intelligence.revision} · {campaign.intelligence.approvedAt ? "approved" : "not approved"}. Each lead gets its own email for every step.</p>
            </div>
            <Button.Root size="small" asChild><Link href={`/outreach/campaigns/${campaign.id}/build?step=sequence`}>Edit in builder</Link></Button.Root>
          </section>
        )}
        {tab === "sequence" && !campaign.intelligence && canManageInitialOutreach && stats.emailsSent === 0 && campaign.status !== "active" && (
          <p className="mb-4 rounded-lg bg-ai-lighter px-3 py-2 text-paragraph-sm text-text-strong-950 ring-1 ring-inset ring-ai-light">
            This campaign sends the same template to everyone. <Link className="text-label-sm text-primary-base underline underline-offset-2" href={`/outreach/campaigns/${campaign.id}/build?step=brief`}>Switch to AI personalization</Link>: each lead gets its own researched email, and these template steps are replaced.
          </p>
        )}
        {sequenceOpened && !campaign.intelligence && (
          <div hidden={tab !== "sequence"}>
            <SequenceTab
              campaignId={campaign.id}
              initialSequence={campaign.sequence}
              emailitDrafting={Boolean(campaign.emailitMailboxId) && canManageInitialOutreach}
              onSaved={() => router.refresh()}
            />
          </div>
        )}
      </div>
    </PageContainer>
  );
}

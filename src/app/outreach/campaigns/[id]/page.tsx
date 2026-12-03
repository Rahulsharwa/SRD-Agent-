import { CampaignSchedulingSettings } from "@/components/scheduling/CampaignSettings";
import Link from "next/link";
import { schedulingSettings } from "@/lib/scheduling/settings";
import { notFound } from "next/navigation";
import CampaignDetailClient from "@/components/outreach/CampaignDetailClient";
import {
  getCampaign,
  getCampaignStats,
  getCampaignLeadsPage,
  getCampaignStepBreakdown,
  getCampaignDailySends,
  getCampaignPulse,
  listCampaigns,
} from "@/lib/outreach/campaigns";
import { listMailboxes } from "@/lib/outreach/mailboxes";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { runInOrganization } from "@/lib/tenancy/scope";

export const dynamic = "force-dynamic";

export default async function CampaignDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await requirePageOrgContext();
  return runInOrganization(ctx.organizationId, () => renderCampaign(id, can(ctx, { integrations: ["manage"] })));
}

async function renderCampaign(id: string, canManageInitialOutreach: boolean) {
  const campaign = await getCampaign(id);
  if (!campaign) notFound();

  // Only the first page of leads is serialized into the document — a campaign
  // with thousands of leads would otherwise ship ~0.9MB of JSON per page load.
  const [stats, mailboxes, leadPage, stepBreakdown, dailySends, pulse, campaigns, scheduling] = await Promise.all([
    getCampaignStats(id),
    listMailboxes(),
    getCampaignLeadsPage(id, { page: 1 }),
    getCampaignStepBreakdown(id),
    getCampaignDailySends(id, { days: 30, timeZone: "Asia/Kolkata" }),
    getCampaignPulse(id),
    listCampaigns(),
    schedulingSettings(),
  ]);
  const otherCampaigns = campaigns
    .filter((c) => c.id !== id)
    .map((c) => ({ id: c.id, name: c.name, status: c.status, mailboxIds: c.mailboxIds }));

  return (
    <div className="flex h-full overflow-hidden bg-bg-white-0">
      <div className="min-w-0 flex-1 overflow-y-auto">
        <section className="border-b border-stroke-soft-200 px-5 py-3 text-paragraph-sm">
          <Link href="/settings/scheduling">Scheduling settings</Link> · {scheduling.provider === "calendly" ? "Calendly" : scheduling.provider === "google" ? "Google Calendar" : "No provider"} · {campaign.scheduling?.calendly?.name || scheduling.config.eventName || "Default meeting type"} · {campaign.scheduling?.bookingMode ?? scheduling.config.bookingMode} · {campaign.scheduling?.conferencing ?? scheduling.config.conferencing}
          {canManageInitialOutreach && <CampaignSchedulingSettings campaignId={id} initial={campaign.scheduling} />}
        </section>
        <CampaignDetailClient
          campaign={campaign}
          stats={stats}
          mailboxes={mailboxes}
          leadPage={leadPage}
          stepBreakdown={stepBreakdown}
          dailySends={dailySends}
          pulse={pulse}
          otherCampaigns={otherCampaigns}
          canManageInitialOutreach={canManageInitialOutreach}
        />
      </div>
    </div>
  );
}

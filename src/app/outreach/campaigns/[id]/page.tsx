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

  const MODE: Record<string, string> = { manual: "booked by hand", automatic: "the prospect confirms", link: "booking link" };
  const CONF: Record<string, string> = { provider: "provider's default call", zoom: "Zoom", meet: "Google Meet", teams: "Teams" };
  const mode = campaign.scheduling?.bookingMode ?? scheduling.config.bookingMode;
  const conferencing = campaign.scheduling?.conferencing ?? scheduling.config.conferencing;
  const bookingSummary = [
    scheduling.provider === "calendly" ? "Calendly" : scheduling.provider === "google" ? "Google Calendar" : "No calendar connected",
    campaign.scheduling?.calendly?.name || scheduling.config.eventName || "default meeting type",
    MODE[mode] ?? mode,
    CONF[conferencing] ?? conferencing,
  ].join(" · ");

  return (
    <div className="flex h-full overflow-hidden bg-bg-white-0">
      <div className="min-w-0 flex-1 overflow-y-auto">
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
          booking={
            <div className="space-y-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-label-sm text-text-strong-950">Meeting booking</h3>
                <Link href="/settings/scheduling" className="text-label-xs text-text-sub-600 hover:text-text-strong-950 hover:underline">Scheduling settings</Link>
              </div>
              <p className="text-paragraph-sm text-text-sub-600">{bookingSummary}</p>
              {canManageInitialOutreach && <CampaignSchedulingSettings campaignId={id} initial={campaign.scheduling} summary="Change for this campaign" />}
            </div>
          }
        />
      </div>
    </div>
  );
}

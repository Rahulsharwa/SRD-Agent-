import Link from "next/link";
import { RiSearchLine, RiSparklingLine } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { KpiCell, KpiStrip } from "@/components/analytics/kit/KpiStrip";
import { EmptyState } from "@/components/page/EmptyState";
import { runStatus } from "@/components/discovery/runView";
import { latestRuns } from "@/lib/discovery/execution/monitor";
import { PageContainer, PageHeader } from "@/components/page/PageHeader";
import { PHASES } from "@/components/discovery/phases";
import { buttonClass, primaryClass } from "@/components/v2/controls";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { methodInfo, methods } from "@/lib/discovery/config";
import { listDiscoveryCampaigns } from "@/lib/discovery/store";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "Lead Discovery" };
const blurb = { discover: "Google search for LinkedIn profiles", enrich: "SignalHire: role, emails, phones", verify: "EmailVerify picks one valid email",
  research: "AI research on the lead and company", sync: "CRM pipeline and Baserow table" } as const;

export default async function Page() {
  const org = await requirePageOrgContext();
  const { total, metrics, rows, runs } = await runInOrganization(org.organizationId, async () => {
    const result = await listDiscoveryCampaigns();
    const recent = result.rows.slice(0, 5);
    return { ...result, rows: recent, runs: await latestRuns(recent.map((row) => row.id)) };
  });
  const editable = can(org, { integrations: ["manage"] });
  return <PageContainer className="space-y-6">
    <PageHeader title="Lead Discovery" description="Find LinkedIn prospects, enrich and verify them, research them, and sync them to the CRM and Baserow."
      actions={<><Link className={buttonClass} href="/lead-discovery/saved-searches">Saved searches</Link>
        <Link className={buttonClass} href="/lead-discovery/campaigns">All campaigns</Link></>} />

    <KpiStrip columns={4}>
      <KpiCell label="Campaigns" value={total.toLocaleString()} context="Keyword, company and profile" />
      <KpiCell label="Approved" value={metrics.approved.toLocaleString()} context="Ready to run" />
      <KpiCell label="Awaiting approval" value={metrics.awaiting_approval.toLocaleString()} context={metrics.awaiting_approval ? "Waiting for an owner or admin" : "Nothing waiting"} />
      <KpiCell label="Drafts" value={metrics.draft.toLocaleString()} context="Not submitted yet" />
    </KpiStrip>

    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12 lg:gap-5">
      <Frame className="lg:col-span-5">
        <FrameHeader title="Start a campaign" description="Pick how the prospects are found." />
        <FramePanel className="p-0 sm:p-0">
          <ul className="divide-y divide-stroke-soft-200">
            {methods.map((method) => <li key={method} className="flex items-center justify-between gap-4 px-4 py-3.5 sm:px-5">
              <div className="min-w-0">
                <p className="text-label-sm text-text-strong-950">{methodInfo[method].label}</p>
                <p className="mt-0.5 text-paragraph-xs text-text-sub-600">{methodInfo[method].description}</p>
              </div>
              {editable && <Link className={method === "keyword" ? primaryClass : buttonClass} href={`/lead-discovery/campaigns/new?method=${method}`} aria-label={`New ${methodInfo[method].label} campaign`}>New</Link>}
            </li>)}
          </ul>
          {!editable && <p className="border-t border-stroke-soft-200 px-4 py-3 text-paragraph-xs text-text-sub-600 sm:px-5">Only owners and admins can create campaigns.</p>}
        </FramePanel>
      </Frame>

      <Frame className="lg:col-span-7">
        <FrameHeader title="Recent campaigns" actions={total > rows.length ? <Link className="text-label-xs text-primary-base underline-offset-2 hover:underline" href="/lead-discovery/campaigns">See all {total}</Link> : undefined} />
        <FramePanel className="p-0 sm:p-0">
          {!rows.length ? (
            <EmptyState compact icon={RiSearchLine} title="No campaigns yet" description="Start a keyword campaign to find your first LinkedIn prospects." />
          ) : (
            <ul className="divide-y divide-stroke-soft-200">
              {rows.map((campaign) => {
                const run = runs.get(campaign.id);
                const state = runStatus(run?.status);
                return <li key={campaign.id} className="flex items-center justify-between gap-4 px-4 py-3 sm:px-5">
                  <div className="min-w-0">
                    <Link className="block truncate text-label-sm text-text-strong-950 underline-offset-2 hover:underline" href={`/lead-discovery/campaigns/${campaign.id}`}>{campaign.name}</Link>
                    <p className="text-paragraph-xs text-text-sub-600">{methodInfo[campaign.method].label}{run ? `, ${run.saved.toLocaleString()} profiles` : ""}</p>
                  </div>
                  <Badge.Root variant="lighter" size="medium" color={state.color} className="shrink-0">{state.label}</Badge.Root>
                </li>;
              })}
            </ul>
          )}
        </FramePanel>
      </Frame>
    </div>

    <Frame>
      <FrameHeader title="What a keyword campaign does" description="Each profile goes through five steps, in order." />
      <FramePanel>
        <ol className="grid gap-4 sm:grid-cols-5 sm:gap-0">
          {PHASES.map((phase, index) => <li key={phase.key} className="relative flex gap-3 sm:flex-col sm:gap-2 sm:pr-4">
            {/* The route: a line from each step to the next. */}
            {index < PHASES.length - 1 && <span aria-hidden="true" className="absolute left-3 top-7 h-[calc(100%-4px)] w-px bg-stroke-soft-200 sm:left-7 sm:top-3 sm:h-px sm:w-[calc(100%-1.75rem)]" />}
            <span className="relative flex size-6 shrink-0 items-center justify-center rounded-full bg-primary-base text-label-xs tabular-nums text-static-white">{index + 1}</span>
            <span><span className="block text-label-sm text-text-strong-950">{phase.label}</span>
              <span className="block text-paragraph-xs text-text-sub-600">{blurb[phase.key]}</span></span>
          </li>)}
        </ol>
        <p className="mt-5 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-stroke-soft-200 pt-4 text-paragraph-xs text-text-sub-600">
          <span className="inline-flex items-center gap-1.5"><RiSparklingLine className="size-4 text-ai-base" aria-hidden="true" />The AI Discovery Strategist suggests keywords and companies from your targeting.</span>
          {can(org, { aiSettings: ["manage"] }) && <Link className="text-label-xs text-primary-base underline-offset-2 hover:underline" href="/agent-workflows?agent=discovery">Configure</Link>}
          <Link className="text-label-xs text-primary-base underline-offset-2 hover:underline" href="/analytics/api-usage?provider=apify&agent=discovery">Search usage</Link>
        </p>
      </FramePanel>
    </Frame>
  </PageContainer>;
}

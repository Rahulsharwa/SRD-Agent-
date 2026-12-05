import Link from "next/link";
import { RiBuilding2Line, RiFileUploadLine, RiSearchLine, RiSparklingLine } from "@remixicon/react";
import { PageContainer, PageHeader } from "@/components/page/PageHeader";
import { buttonClass, primaryClass } from "@/components/v2/controls";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { methodInfo, methods } from "@/lib/discovery/config";
import { listDiscoveryCampaigns } from "@/lib/discovery/store";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "Lead Discovery" };
const icons = { keyword: RiSearchLine, company: RiBuilding2Line, profile: RiFileUploadLine };
const action = { keyword: "Create keyword campaign", company: "Create company campaign", profile: "Create profile campaign" };

export default async function Page() {
  const org = await requirePageOrgContext();
  const { total, metrics } = await runInOrganization(org.organizationId, () => listDiscoveryCampaigns());
  const editable = can(org, { integrations: ["manage"] });
  return <PageContainer className="space-y-6">
    <PageHeader title="Lead Discovery" description="Build and approve discovery campaigns for your workspace."
      actions={<><Link className={buttonClass} href="/lead-discovery/saved-searches">Saved searches</Link>
        <Link className={primaryClass} href="/lead-discovery/campaigns">Discovery campaigns</Link></>} />
    <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {([["Campaigns", total], ["Drafts", metrics.draft], ["Awaiting approval", metrics.awaiting_approval], ["Approved", metrics.approved]] as const)
        .map(([label, value]) => <div key={label} className="rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-4">
          <dt className="text-paragraph-sm text-text-sub-600">{label}</dt><dd className="mt-1 text-title-h5">{value}</dd>
        </div>)}
    </dl>
    <section className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-5">
      <div>
        <h2 className="flex items-center gap-2 text-label-md"><RiSparklingLine className="size-5 text-primary-base" aria-hidden />AI Discovery Strategist</h2>
        <p className="mt-1 text-paragraph-sm text-text-sub-600">Review keyword and company suggestions in a saved campaign.</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {can(org, { aiSettings: ["manage"] }) && <Link className={buttonClass} href="/agent-workflows?agent=discovery">Configure strategist</Link>}
        <Link className={buttonClass} href="/analytics/api-usage?provider=discovery-fixture&agent=discovery">Discovery usage</Link>
      </div>
    </section>
    <div className="grid gap-4 md:grid-cols-3">
      {methods.map((method) => {
        const Icon = icons[method];
        return <section key={method} className="flex flex-col items-start gap-3 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-5">
          <div className="rounded-lg bg-bg-weak-50 p-2"><Icon className="size-5" aria-hidden="true" /></div>
          <h2 className="text-label-md">{methodInfo[method].label}</h2>
          <p className="flex-1 text-paragraph-sm text-text-sub-600">{methodInfo[method].description}</p>
          {editable && <Link className={buttonClass} href={`/lead-discovery/campaigns/new?method=${method}`}>{action[method]}</Link>}
        </section>;
      })}
    </div>
    <section className="rounded-xl border border-stroke-soft-200 p-4">
      <h2 className="text-label-md">Execution</h2>
      <p className="mt-1 text-paragraph-sm text-text-sub-600">Prepare, review and approve search criteria. Live discovery, enrichment, CRM sync and research are unavailable.</p>
    </section>
  </PageContainer>;
}

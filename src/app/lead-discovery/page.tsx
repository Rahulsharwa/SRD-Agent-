import Link from "next/link";
import { RiBuilding2Line, RiFileUploadLine, RiSearchLine, RiSparklingLine } from "@remixicon/react";
import { PageContainer, PageHeader } from "@/components/page/PageHeader";
import { PHASES } from "@/components/discovery/phases";
import { buttonClass, primaryClass } from "@/components/v2/controls";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { methodInfo, methods } from "@/lib/discovery/config";
import { listDiscoveryCampaigns } from "@/lib/discovery/store";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "Lead Discovery" };
const icons = { keyword: RiSearchLine, company: RiBuilding2Line, profile: RiFileUploadLine };
const blurb = { discover: "Google search for LinkedIn profiles", enrich: "SignalHire: role, emails, phones", verify: "EmailVerify picks one valid email",
  research: "AI research on the lead and company", sync: "CRM pipeline and Baserow table" } as const;
const action = { keyword: "Create keyword campaign", company: "Create company campaign", profile: "Create profile campaign" };

export default async function Page() {
  const org = await requirePageOrgContext();
  const { total, metrics } = await runInOrganization(org.organizationId, () => listDiscoveryCampaigns());
  const editable = can(org, { integrations: ["manage"] });
  return <PageContainer className="space-y-6">
    <PageHeader title="Lead Discovery" description="Find LinkedIn prospects, enrich and verify them, research them, and sync them to the CRM and Baserow."
      actions={<><Link className={buttonClass} href="/lead-discovery/saved-searches">Saved searches</Link>
        <Link className={primaryClass} href="/lead-discovery/campaigns">Discovery campaigns</Link></>} />
    <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {([["Campaigns", total], ["Drafts", metrics.draft], ["Awaiting approval", metrics.awaiting_approval], ["Approved", metrics.approved]] as const)
        .map(([label, value]) => <div key={label} className="rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-4">
          <dt className="text-paragraph-sm text-text-sub-600">{label}</dt><dd className="mt-1 text-title-h5">{value}</dd>
        </div>)}
    </dl>
    <section aria-labelledby="phases-heading" className="space-y-3 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-5">
      <h2 id="phases-heading" className="text-label-md">How a keyword campaign works</h2>
      <ol className="grid gap-3 sm:grid-cols-5">
        {PHASES.map((phase, index) => <li key={phase.key} className="flex gap-2.5 sm:flex-col sm:gap-1.5">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-bg-weak-50 text-label-xs tabular-nums text-text-sub-600">{index + 1}</span>
          <span><span className="block text-label-sm">{phase.label}</span>
            <span className="block text-paragraph-xs text-text-sub-600">{blurb[phase.key]}</span></span>
        </li>)}
      </ol>
    </section>
    <section className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-stroke-soft-200 bg-bg-white-0 p-5">
      <div>
        <h2 className="flex items-center gap-2 text-label-md"><RiSparklingLine className="size-5 text-primary-base" aria-hidden />AI Discovery Strategist</h2>
        <p className="mt-1 text-paragraph-sm text-text-sub-600">Suggests keywords and companies from your organization targeting, inside each campaign.</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {can(org, { aiSettings: ["manage"] }) && <Link className={buttonClass} href="/agent-workflows?agent=discovery">Configure strategist</Link>}
        <Link className={buttonClass} href="/analytics/api-usage?provider=apify&agent=discovery">Search usage</Link>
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
  </PageContainer>;
}

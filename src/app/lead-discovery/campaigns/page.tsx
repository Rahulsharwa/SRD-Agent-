import Link from "next/link";
import { z } from "zod";
import { PageContainer, PageHeader } from "@/components/page/PageHeader";
import { buttonClass } from "@/components/v2/controls";
import { requirePageOrgContext } from "@/lib/auth/context";
import { methodInfo } from "@/lib/discovery/config";
import { listDiscoveryCampaigns } from "@/lib/discovery/store";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "Discovery campaigns" };

export default async function Page({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const org = await requirePageOrgContext();
  const page = z.coerce.number().int().min(1).max(10000).catch(1).parse((await searchParams).page);
  const result = await runInOrganization(org.organizationId, () => listDiscoveryCampaigns(page));
  return <PageContainer className="space-y-5">
    <PageHeader title="Discovery campaigns" back={{ href: "/lead-discovery", label: "Lead Discovery" }}
      description="Review approvals and open a campaign to see its saved configuration." />
    {!result.rows.length ? <p className="rounded-xl border border-stroke-soft-200 p-5 text-paragraph-sm">No campaigns on this page.</p>
      : <div className="overflow-x-auto rounded-xl border border-stroke-soft-200">
        <table className="w-full text-left text-paragraph-sm">
          <thead className="bg-bg-weak-50 text-text-sub-600"><tr>
            <th scope="col" className="p-3">Campaign</th><th scope="col" className="p-3">Method</th>
            <th scope="col" className="p-3">Approval</th><th scope="col" className="p-3">Revision</th>
          </tr></thead>
          <tbody>{result.rows.map((campaign) => <tr key={campaign.id} className="border-t border-stroke-soft-200">
            <td className="p-3"><Link className="font-medium underline decoration-stroke-soft-200 underline-offset-4" href={`/lead-discovery/campaigns/${campaign.id}`}>{campaign.name}</Link></td>
            <td className="p-3">{methodInfo[campaign.method].label}</td>
            <td className="p-3 capitalize">{campaign.approvalStatus.replaceAll("_", " ")}</td><td className="p-3">{campaign.revision}</td>
          </tr>)}</tbody>
        </table>
      </div>}
    <nav aria-label="Campaign pages" className="flex gap-3">
      {page > 1 && <Link className={buttonClass} href={`?page=${page - 1}`}>Previous page</Link>}
      {page * result.pageSize < result.total && <Link className={buttonClass} href={`?page=${page + 1}`}>Next page</Link>}
    </nav>
  </PageContainer>;
}

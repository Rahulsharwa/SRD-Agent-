import Link from "next/link";
import { z } from "zod";
import * as Badge from "@/components/alignui/badge";
import { PageContainer, PageHeader } from "@/components/page/PageHeader";
import { buttonClass, primaryClass } from "@/components/v2/controls";
import { runStatus } from "@/components/discovery/runView";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { methodInfo } from "@/lib/discovery/config";
import { latestRuns } from "@/lib/discovery/execution/monitor";
import { listDiscoveryCampaigns } from "@/lib/discovery/store";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "Discovery campaigns" };

const approval = { draft: { label: "Draft", color: "gray" }, awaiting_approval: { label: "Awaiting approval", color: "orange" },
  approved: { label: "Approved", color: "green" } } as const;

export default async function Page({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const org = await requirePageOrgContext();
  const page = z.coerce.number().int().min(1).max(10000).catch(1).parse((await searchParams).page);
  const { result, runs } = await runInOrganization(org.organizationId, async () => {
    const result = await listDiscoveryCampaigns(page);
    return { result, runs: await latestRuns(result.rows.map((row) => row.id)) };
  });
  const editable = can(org, { integrations: ["manage"] });
  return <PageContainer className="space-y-5">
    <PageHeader title="Discovery campaigns" back={{ href: "/lead-discovery", label: "Lead Discovery" }}
      description="Open a campaign to edit its keywords, run it and see the profiles it found."
      actions={editable ? <Link className={primaryClass} href="/lead-discovery/campaigns/new?method=keyword">New keyword campaign</Link> : undefined} />
    {!result.rows.length ? <div className="rounded-xl border border-dashed border-stroke-soft-200 p-10 text-center">
      <p className="text-label-md">{page > 1 ? "No campaigns on this page" : "No campaigns yet"}</p>
      <p className="mt-1 text-paragraph-sm text-text-sub-600">Create a campaign to start finding LinkedIn prospects.</p>
    </div>
      : <div className="overflow-x-auto rounded-xl border border-stroke-soft-200 bg-bg-white-0">
        <table className="w-full min-w-[40rem] text-left text-paragraph-sm">
          <thead className="bg-bg-weak-50 text-paragraph-xs text-text-sub-600"><tr>
            <th scope="col" className="px-4 py-2.5 font-medium">Campaign</th><th scope="col" className="px-4 py-2.5 font-medium">Approval</th>
            <th scope="col" className="px-4 py-2.5 font-medium">Last run</th><th scope="col" className="px-4 py-2.5 text-right font-medium">Profiles</th>
          </tr></thead>
          <tbody>{result.rows.map((campaign) => {
            const run = runs.get(campaign.id);
            const state = runStatus(run?.status);
            const tone = approval[campaign.approvalStatus];
            return <tr key={campaign.id} className="border-t border-stroke-soft-200 hover:bg-bg-weak-50">
              <td className="px-4 py-3">
                <Link className="font-medium text-text-strong-950 underline-offset-4 hover:underline" href={`/lead-discovery/campaigns/${campaign.id}`}>{campaign.name}</Link>
                <p className="text-paragraph-xs text-text-sub-600">{methodInfo[campaign.method].label} · revision {campaign.revision}</p>
              </td>
              <td className="px-4 py-3"><Badge.Root variant="lighter" size="medium" color={tone.color}>{tone.label}</Badge.Root></td>
              <td className="px-4 py-3">
                <Badge.Root variant="lighter" size="medium" color={state.color}>{state.label}</Badge.Root>
                {run && <p className="mt-1 text-paragraph-xs text-text-sub-600">
                  {new Date(run.created_at).toLocaleDateString(undefined, { dateStyle: "medium" })}{run.mode === "fixture" && " · sample data"}</p>}
              </td>
              <td className="px-4 py-3 text-right tabular-nums">{run ? run.saved : "—"}</td>
            </tr>;
          })}</tbody>
        </table>
      </div>}
    {(page > 1 || page * result.pageSize < result.total) && <nav aria-label="Campaign pages" className="flex items-center gap-3">
      {page > 1 && <Link className={buttonClass} href={`?page=${page - 1}`}>Previous</Link>}
      <span className="text-paragraph-sm text-text-sub-600">Page {page} of {Math.max(1, Math.ceil(result.total / result.pageSize))}</span>
      {page * result.pageSize < result.total && <Link className={buttonClass} href={`?page=${page + 1}`}>Next</Link>}
    </nav>}
  </PageContainer>;
}

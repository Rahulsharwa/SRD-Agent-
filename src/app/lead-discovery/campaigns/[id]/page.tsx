import { notFound } from "next/navigation";
import { z } from "zod";
import { PageContainer, PageHeader } from "@/components/page/PageHeader";
import { ExecutionPanel } from "@/components/discovery/ExecutionPanel";
import { executionMonitor } from "@/lib/discovery/execution/monitor";
import { discoveryFixturesEnabled } from "@/lib/discovery/execution/fixture-config";
import { apifyToken } from "@/lib/discovery/execution/live-runner";
import { DiscoveryEditor } from "@/components/discovery/Editor";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { methodInfo } from "@/lib/discovery/config";
import { DiscoveryError, getDiscoveryCampaign } from "@/lib/discovery/store";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "Discovery campaign" };

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const org = await requirePageOrgContext();
  const id = z.uuid().safeParse((await params).id);
  if (!id.success) notFound();
  const item = await runInOrganization(org.organizationId, () => getDiscoveryCampaign(id.data)).catch((error: unknown) => {
    if (error instanceof DiscoveryError && error.status === 404) notFound();
    throw error;
  });
  const { campaign, config } = item;
  const monitor = await runInOrganization(org.organizationId, () => executionMonitor(id.data));
  const canEdit = can(org, { integrations: ["manage"] });
  const status = monitor.history[0]?.status;
  const editingLocked = status && status !== "cancelled" && status !== "completed";
  return <PageContainer className="max-w-4xl space-y-5">
    <PageHeader title={campaign.name} description={methodInfo[campaign.method].label} back={{ href: "/lead-discovery/campaigns", label: "Discovery campaigns" }}
      badge={<span className="rounded-md bg-bg-weak-50 px-2 py-1 text-label-xs capitalize">{campaign.approvalStatus.replaceAll("_", " ")}</span>} />
    <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      {([["Discovery", campaign.discoveryStatus], ["Enrichment", campaign.enrichmentStatus],
        ["CRM sync", campaign.synchronizationStatus], ["Research", campaign.researchStatus]] as const).map(([label, value]) => (
        <div key={label} className="rounded-lg border border-stroke-soft-200 p-3">
          <dt className="text-label-sm">{label}</dt><dd className="text-paragraph-xs capitalize text-text-sub-600">{value.replaceAll("_", " ")}</dd>
        </div>
      ))}
    </dl>
    {editingLocked && <p className="text-paragraph-sm text-text-sub-600">Complete or cancel the current run to edit this revision.</p>}
    <DiscoveryEditor key={`${campaign.id}:${campaign.revision}:${campaign.approvalStatus}`} initial={config} campaignId={campaign.id}
      revision={campaign.revision} status={campaign.approvalStatus} canEdit={canEdit && !editingLocked} />
    <ExecutionPanel key={["execution", campaign.id, campaign.revision, campaign.approvalStatus].join(":")} campaignId={campaign.id}
      monitor={monitor} fixtures={discoveryFixturesEnabled()} live={config.method === "keyword" && !!await apifyToken()} canEdit={canEdit} />
    <details className="rounded-xl border border-stroke-soft-200 p-4">
      <summary className="cursor-pointer text-label-sm">Revision history</summary>
      <ul className="mt-2 space-y-2">{item.history.map((entry) => <li key={entry.revision}>
        <details><summary className="cursor-pointer text-paragraph-sm">Revision {entry.revision} · {entry.config.name}</summary>
          <pre className="whitespace-pre-wrap break-words py-2 text-paragraph-xs">{JSON.stringify(entry.config, null, 2)}</pre></details>
      </li>)}</ul>
    </details>
  </PageContainer>;
}

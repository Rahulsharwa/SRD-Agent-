import { notFound } from "next/navigation";
import { z } from "zod";
import * as Badge from "@/components/alignui/badge";
import { PageContainer, PageHeader } from "@/components/page/PageHeader";
import { CampaignPhases } from "@/components/discovery/CampaignPhases";
import { ExecutionPanel } from "@/components/discovery/ExecutionPanel";
import { executionMonitor } from "@/lib/discovery/execution/monitor";
import { discoveryFixturesEnabled } from "@/lib/discovery/execution/fixture-config";
import { apifyConnected } from "@/lib/discovery/execution/live-runner";
import { pipelineView } from "@/lib/discovery/pipeline/view.server";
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
  const keyword = config.method === "keyword";
  const [monitor, apify, pipeline] = await runInOrganization(org.organizationId, () =>
    Promise.all([executionMonitor(id.data), keyword ? apifyConnected() : false, keyword ? pipelineView(id.data, "all") : null]));
  const canEdit = can(org, { integrations: ["manage"] });
  const status = monitor.history[0]?.status;
  const editingLocked = status && status !== "cancelled" && status !== "completed";
  const approval = { draft: { label: "Draft", color: "gray" }, awaiting_approval: { label: "Awaiting approval", color: "orange" },
    approved: { label: "Approved", color: "green" } } as const;
  const tone = approval[campaign.approvalStatus];
  const editor = <DiscoveryEditor key={`${campaign.id}:${campaign.revision}:${campaign.approvalStatus}`} initial={config} campaignId={campaign.id}
    revision={campaign.revision} status={campaign.approvalStatus} canEdit={canEdit && !editingLocked} />;
  const execution = <ExecutionPanel key={["execution", campaign.id, campaign.revision, campaign.approvalStatus].join(":")} campaignId={campaign.id}
    monitor={monitor} fixtures={discoveryFixturesEnabled()} live={apify} canEdit={canEdit} />;
  const discovering = monitor.selected?.mode === "live" && ["queued", "running", "reconciling", "cancelling"].includes(monitor.selected.status);
  // Keyword campaigns run five phases: find → enrich → verify → research → CRM & Baserow.
  const runs = keyword ? <CampaignPhases campaignId={campaign.id} initial={pipeline} found={0} discovering={discovering} canEdit={canEdit}>
    {execution}</CampaignPhases> : execution;
  // Once approved, the run and its results are what people come back for; before that, the setup is.
  const runFirst = monitor.approved || monitor.history.length > 0;
  return <PageContainer className="max-w-4xl space-y-5">
    <PageHeader title={campaign.name} description={methodInfo[campaign.method].label} back={{ href: "/lead-discovery/campaigns", label: "Discovery campaigns" }}
      badge={<Badge.Root variant="lighter" size="medium" color={tone.color}>{tone.label}</Badge.Root>} />
    {editingLocked && <p className="rounded-lg bg-bg-weak-50 p-3 text-paragraph-sm text-text-sub-600">The setup is locked while a run is in progress. Stop or finish the run to edit it.</p>}
    {runFirst ? <>{runs}{editor}</> : <>{editor}{runs}</>}
    {item.history.length > 1 && <details className="rounded-xl border border-stroke-soft-200 bg-bg-white-0">
      <summary className="cursor-pointer px-4 py-3 text-label-sm text-text-sub-600">Revision history</summary>
      <ul className="divide-y divide-stroke-soft-200 border-t border-stroke-soft-200">{item.history.map((entry) => <li key={entry.revision} className="px-4 py-2">
        <details><summary className="cursor-pointer text-paragraph-sm">Revision {entry.revision} · {entry.config.name}
          <span className="ml-2 text-paragraph-xs text-text-sub-600">{new Date(entry.createdAt).toLocaleDateString(undefined, { dateStyle: "medium" })}</span></summary>
          <pre className="mt-2 whitespace-pre-wrap break-words rounded-lg bg-bg-weak-50 p-3 text-paragraph-xs">{JSON.stringify(entry.config, null, 2)}</pre></details>
      </li>)}</ul>
    </details>}
  </PageContainer>;
}

import { notFound, redirect } from "next/navigation";
import { CampaignBuilder, BUILDER_STEPS, type BuilderStepId } from "@/components/outreach/builder/CampaignBuilder";
import { PageContainer } from "@/components/page/PageHeader";
import { emptyBrief } from "@/components/outreach/builder/api";
import { getCampaign, getCampaignLeadsPage } from "@/lib/outreach/campaigns";
import { listMailboxes } from "@/lib/outreach/mailboxes";
import { agentModelSettings } from "@/lib/agent-models/store";
import { getByokSettings } from "@/lib/ai/byok";
import { currentPublishedPrompt } from "@/lib/agent-prompts/store";
import { approvedOrganizationProfile } from "@/lib/organization-intelligence/store";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { runInOrganization } from "@/lib/tenancy/scope";

export const dynamic = "force-dynamic";

/** The AI-native campaign builder (ADR-005 §8). Template campaigns keep their own detail page. */
export default async function CampaignBuildPage({ params, searchParams }: {
  params: Promise<{ id: string }>; searchParams: Promise<{ step?: string }>;
}) {
  const [{ id }, { step }] = await Promise.all([params, searchParams]);
  const ctx = await requirePageOrgContext();
  const canEdit = can(ctx, { integrations: ["manage"] });
  const data = await runInOrganization(ctx.organizationId, async () => {
    const campaign = await getCampaign(id);
    if (!campaign) notFound();
    // A template campaign that has sent nothing can switch to AI personalization: its first save creates strategy v1.
    const convertible = canEdit && !campaign.intelligence && (campaign.status === "draft" || campaign.status === "paused");
    if (!campaign.intelligence && !convertible) redirect(`/outreach/campaigns/${id}`);
    const [leads, mailboxes, byok, model, outreach, followUp, profile] = await Promise.all([
      getCampaignLeadsPage(id, { page: 1, pageSize: 1 }), listMailboxes(), getByokSettings(), agentModelSettings("outreach"),
      currentPublishedPrompt("outreach"), currentPublishedPrompt("followUp"), approvedOrganizationProfile(),
    ]);
    return {
      campaign: { id: campaign.id, name: campaign.name, status: campaign.status, priority: campaign.priority,
        emailitMailboxId: campaign.emailitMailboxId, mailboxIds: campaign.mailboxIds },
      strategy: campaign.intelligence ?? { revision: 0, mode: "manual" as const, brief: emptyBrief, steps: [], approvedAt: null, approvedBy: null, history: [] },
      leadCount: leads.total,
      readiness: { aiConnected: Boolean(byok.connectionId && (model.primary ?? byok.defaultModel)), outreachPrompt: Boolean(outreach),
        followUpPrompt: Boolean(followUp), profileApproved: Boolean(profile) },
      senders: mailboxes.filter((mailbox) => mailbox.status !== "disabled").map((mailbox) => ({
        id: mailbox.id, email: mailbox.emailAddress, provider: mailbox.provider === "emailit" ? "emailit" as const : "gmail" as const,
        status: mailbox.status, dailySendLimit: mailbox.dailySendLimit })),
    };
  });
  const initialStep: BuilderStepId = BUILDER_STEPS.some((item) => item.id === step) ? step as BuilderStepId
    : data.leadCount ? (data.strategy.approvedAt ? "preview" : "brief") : "audience";

  return (
    <PageContainer>
      <CampaignBuilder campaign={data.campaign} initialStrategy={data.strategy} initialLeadCount={data.leadCount} canEdit={canEdit}
        readiness={data.readiness} senders={data.senders} initialStep={initialStep} />
    </PageContainer>
  );
}

import { notFound, redirect } from "next/navigation";
import { CampaignBuilder } from "@/components/outreach/builder/CampaignBuilder";
import { PageContainer } from "@/components/page/PageHeader";
import { BUILDER_STEPS, emptyBrief, type BuilderStepId, type InitialPreview } from "@/components/outreach/builder/api";
import { getCampaign, getCampaignLeadsPage } from "@/lib/outreach/campaigns";
import { listMailboxes } from "@/lib/outreach/mailboxes";
import { agentModelSettings } from "@/lib/agent-models/store";
import { getByokSettings } from "@/lib/ai/byok";
import { currentPublishedPrompt } from "@/lib/agent-prompts/store";
import { agentDisplayName, modelRoleFor } from "@/lib/agent-prompts/config";
import { campaignAgents, type BuilderReadiness } from "@/lib/outreach/intelligence/readiness";
import { approvedOrganizationProfile } from "@/lib/organization-intelligence/store";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { runInOrganization } from "@/lib/tenancy/scope";
import { draftListQuery, listDrafts } from "@/lib/outreach/intelligence/drafts";
import { leadPreviewPayload } from "@/lib/outreach/intelligence/preview";
import { campaignJobs } from "@/lib/outreach/intelligence/jobs";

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
    // The agents this campaign's emails need (every new campaign: the email plan, the Sequence writer and the First-touch writer).
    const agents = campaignAgents({ v2: Boolean(campaign.intelligence?.context), steps: campaign.intelligence?.steps.length ?? 1 });
    const [leads, mailboxes, byok, model, published, profile] = await Promise.all([
      getCampaignLeadsPage(id, { page: 1, pageSize: 1 }), listMailboxes(), getByokSettings(), agentModelSettings(modelRoleFor(agents.at(-1)!)),
      Promise.all(agents.map((agent) => currentPublishedPrompt(agent))),
      approvedOrganizationProfile(),
    ]);
    const readiness: BuilderReadiness = { providerConnected: Boolean(byok.connectionId), modelChosen: Boolean(model.primary ?? byok.defaultModel),
      missingAgents: agents.filter((_, index) => !published[index]).map((agent) => ({ id: agent, name: agentDisplayName(agent) })),
      profileApproved: Boolean(profile) };
    return {
      campaign: { id: campaign.id, name: campaign.name, status: campaign.status, priority: campaign.priority,
        emailitMailboxId: campaign.emailitMailboxId, mailboxIds: campaign.mailboxIds },
      strategy: campaign.intelligence ?? { revision: 0, mode: "manual" as const, brief: emptyBrief, steps: [], approvedAt: null, approvedBy: null, history: [] },
      leadCount: leads.total,
      offerings: (profile?.profile.services ?? []).map((service) => service.name).filter(Boolean),
      readiness,
      senders: mailboxes.filter((mailbox) => mailbox.status !== "disabled").map((mailbox) => ({
        id: mailbox.id, email: mailbox.emailAddress, provider: mailbox.provider === "emailit" ? "emailit" as const : "gmail" as const,
        status: mailbox.status, dailySendLimit: mailbox.dailySendLimit })),
    };
  });
  const initialStep: BuilderStepId = BUILDER_STEPS.some((item) => item.id === step) ? step as BuilderStepId
    : data.leadCount ? (data.strategy.approvedAt ? "preview" : "brief") : "audience";
  // Preview opens with its first page and first lead already rendered (ADR-006 §9): no chained client requests.
  const initialPreview = initialStep === "preview" && data.strategy.approvedAt ? await runInOrganization(ctx.organizationId, async () => {
    const [drafts, jobs] = await Promise.all([listDrafts(id, draftListQuery.parse({ step: "1" })), campaignJobs(id)]);
    const first = drafts.rows[0];
    const lead = first ? await leadPreviewPayload(id, first.leadId, 1).catch(() => null) : null;
    // Serialized exactly as the API sends it (dates as ISO strings).
    return JSON.parse(JSON.stringify({ drafts, lead, jobs })) as InitialPreview;
  }).catch(() => undefined) : undefined;

  return (
    <PageContainer>
      <CampaignBuilder campaign={data.campaign} initialStrategy={data.strategy} initialLeadCount={data.leadCount} canEdit={canEdit}
        readiness={data.readiness} senders={data.senders} offerings={data.offerings} initialStep={initialStep} initialPreview={initialPreview} />
    </PageContainer>
  );
}

import { schedulingSettings } from "@/lib/scheduling/settings";
import { NewCampaignForm } from "@/components/outreach/builder/NewCampaignForm";
import { PageContainer } from "@/components/page/PageHeader";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { listEmailitConnections } from "@/lib/outreach/emailit/connections";
import { runInOrganization } from "@/lib/tenancy/scope";
import { approvedOrganizationProfile } from "@/lib/organization-intelligence/store";
import { organizationTimeZone } from "@/lib/analytics/metrics.server";

export default async function NewCampaignPage() {
  const org = await requirePageOrgContext();
  const canManageConnections = can(org, { integrations: ["manage"] });
  const { connections, config, offerings, timezone } = await runInOrganization(org.organizationId, async () => ({
    connections: canManageConnections ? await listEmailitConnections() : [],
    config: (await schedulingSettings()).config,
    // The primary-offering choices come from the approved company profile's services.
    offerings: ((await approvedOrganizationProfile())?.profile.services ?? []).map((service) => service.name).filter(Boolean),
    timezone: await organizationTimeZone(),
  }));
  const emailit = connections.filter((item) => item.status !== "disabled").map((item) => ({
    id: item.id, name: item.name, email: item.senderEmail, ready: item.status === "connected" && item.sendingVerified }));
  const preferred = config.outbound === "emailit" ? emailit.filter((item) => item.ready) : [];

  return (
    <PageContainer>
      <NewCampaignForm emailit={emailit} defaultSender={preferred.length === 1 ? preferred[0]!.id : ""} canManageConnections={canManageConnections}
        offerings={offerings} timezone={timezone} />
    </PageContainer>
  );
}

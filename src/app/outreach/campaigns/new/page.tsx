import { schedulingSettings } from "@/lib/scheduling/settings";
import { NewCampaignForm } from "@/components/outreach/builder/NewCampaignForm";
import { PageContainer } from "@/components/page/PageHeader";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { listEmailitConnections } from "@/lib/outreach/emailit/connections";
import { runInOrganization } from "@/lib/tenancy/scope";

export default async function NewCampaignPage() {
  const org = await requirePageOrgContext();
  const canManageConnections = can(org, { integrations: ["manage"] });
  const { connections, config } = await runInOrganization(org.organizationId, async () => ({
    connections: canManageConnections ? await listEmailitConnections() : [],
    config: (await schedulingSettings()).config,
  }));
  const emailit = connections.filter((item) => item.status !== "disabled").map((item) => ({
    id: item.id, name: item.name, email: item.senderEmail, ready: item.status === "connected" && item.sendingVerified }));
  const preferred = config.outbound === "emailit" ? emailit.filter((item) => item.ready) : [];

  return (
    <PageContainer>
      <NewCampaignForm emailit={emailit} defaultSender={preferred.length === 1 ? preferred[0]!.id : ""} canManageConnections={canManageConnections} />
    </PageContainer>
  );
}

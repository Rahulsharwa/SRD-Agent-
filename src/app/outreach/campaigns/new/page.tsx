import { schedulingSettings } from "@/lib/scheduling/settings";
import CampaignWizard from "@/components/outreach/wizard/CampaignWizard";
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
  const preferred = config.outbound === "emailit" ? connections.filter((item) => item.status === "connected" && item.sendingVerified) : [];

  return (
    <PageContainer>
      <CampaignWizard defaultEmailitMailboxId={preferred.length === 1 ? preferred[0].id : ""} canManageConnections={canManageConnections} emailitConnections={connections
        .filter((connection) => connection.status !== "disabled")
        .map(({ id, name, status }) => ({ id, name, status }))} />
    </PageContainer>
  );
}

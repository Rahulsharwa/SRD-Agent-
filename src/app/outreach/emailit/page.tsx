import { EmailitConnections } from "@/components/outreach/emailit/Connections";
import { PageContainer, PageHeader } from "@/components/page/PageHeader";
import { Callout } from "@/components/settings/SettingsKit";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { listEmailitConnections } from "@/lib/outreach/emailit/connections";
import { runInOrganization } from "@/lib/tenancy/scope";

export default async function Page() {
  const org = await requirePageOrgContext();
  const allowed = can(org, { integrations: ["manage"] });
  return <PageContainer><PageHeader title="Campaign email connections" description="Connect an email provider for sending and receiving campaign replies." />
    <div className="mt-6">
    {allowed ? <EmailitConnections initial={await runInOrganization(org.organizationId, listEmailitConnections)} /> : <Callout tone="info">Only owners and admins can manage email connections. Ask one of them to connect a provider.</Callout>}
  </div></PageContainer>;
}

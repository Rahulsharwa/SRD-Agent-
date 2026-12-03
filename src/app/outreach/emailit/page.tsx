import { EmailitConnections } from "@/components/outreach/emailit/Connections";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { listEmailitConnections } from "@/lib/outreach/emailit/connections";
import { runInOrganization } from "@/lib/tenancy/scope";

export default async function Page() {
  const org = await requirePageOrgContext();
  const allowed = can(org, { integrations: ["manage"] });
  return <SettingsPage title="Campaign email connections" description="Connect an email provider for sending and receiving campaign replies.">
    {allowed ? <EmailitConnections initial={await runInOrganization(org.organizationId, listEmailitConnections)} /> : <p>Only owners and admins can manage email connections.</p>}
  </SettingsPage>;
}

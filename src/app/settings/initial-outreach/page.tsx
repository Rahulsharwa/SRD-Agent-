import { can, requirePageOrgContext } from "@/lib/auth/context";
import { runInOrganization } from "@/lib/tenancy/scope";
import { initialSendingSettings } from "@/lib/initial-outreach/settings";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { Callout } from "@/components/settings/SettingsKit";
import { SendingSettings } from "@/components/initial-outreach/SendingSettings";

export const metadata = { title: "Initial Outreach Sending" };

export default async function Page({ searchParams }: { searchParams: Promise<{ campaign?: string }> }) {
  const org = await requirePageOrgContext();
  const settings = can(org, { integrations: ["manage"] }) ? await runInOrganization(org.organizationId, initialSendingSettings) : null;
  const campaign = (await searchParams).campaign;
  return <SettingsPage title="Initial Outreach Sending" description="Choose a workspace default and campaign overrides.">
    {settings ? <SendingSettings initial={settings} initialCampaign={settings.campaigns.find(({ id }) => id === campaign)?.id ?? ""} />
      : <Callout tone="info">Only owners and admins can change sending modes.</Callout>}
  </SettingsPage>;
}

import { SchedulingSettings } from "@/components/scheduling/Settings";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { schedulingSettings } from "@/lib/scheduling/settings";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "Meeting scheduling" };

export default async function Page() {
  const org = await requirePageOrgContext();
  const { config, provider } = await runInOrganization(org.organizationId, schedulingSettings);
  return <SettingsPage title="Meeting scheduling" description="Manage Calendly priority, Calendar authorization, and workspace preferences.">
    {can(org, { integrations: ["manage"] }) ? <SchedulingSettings initial={{ config, provider }} /> : <p>{provider ?? "No scheduling provider connected"}</p>}
  </SettingsPage>;
}

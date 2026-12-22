import { ApiBudgetsEditor } from "@/components/settings/ApiBudgetsEditor";
import { Callout } from "@/components/settings/SettingsKit";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { budgetStatuses } from "@/lib/api-usage/budgets";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "API spending limits" };

export default async function Page() {
  const ctx = await requirePageOrgContext();
  const statuses = can(ctx, { aiSettings: ["manage"] }) ? await runInOrganization(ctx.organizationId, budgetStatuses) : null;
  return <SettingsPage title="API spending limits" description="Set spending alerts and control when AI and paid provider requests pause.">
    {statuses ? <ApiBudgetsEditor key={ctx.organizationId} initial={statuses} /> : <Callout tone="info">Only an organization owner or admin can manage budgets.</Callout>}
  </SettingsPage>;
}

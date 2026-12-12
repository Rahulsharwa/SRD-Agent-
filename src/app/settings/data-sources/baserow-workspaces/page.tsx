import { BaserowSettings } from "@/components/baserow/BaserowSettings";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { Callout } from "@/components/settings/SettingsKit";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { workspaceViews } from "@/lib/baserow/structure.server";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "Baserow" };
export const dynamic = "force-dynamic";

export default async function Page() {
  const ctx = await requirePageOrgContext();
  const canManage = can(ctx, { integrations: ["manage"] });
  const initial = canManage ? await runInOrganization(ctx.organizationId, () => workspaceViews()) : null;
  return (
    <SettingsPage
      title="Baserow"
      description="Connect Baserow, point each AgentSDR workspace at it, and check that its tables match what AgentSDR expects."
    >
      {initial ? <BaserowSettings initial={initial} /> : <Callout tone="info">Only owners and admins can manage Baserow connections and workspaces.</Callout>}
    </SettingsPage>
  );
}

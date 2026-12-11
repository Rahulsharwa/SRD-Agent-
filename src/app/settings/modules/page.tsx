import { ModulesSettings } from "@/components/settings/ModulesSettings";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { organizationModuleState } from "@/lib/modules/modules.server";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "Modules" };
export const dynamic = "force-dynamic";

export default async function Page() {
  const ctx = await requirePageOrgContext();
  const modules = await runInOrganization(ctx.organizationId, () => organizationModuleState());
  return (
    <SettingsPage
      title="Modules"
      description="Choose which channels this organization uses. A hidden module leaves the sidebar, search and Settings, and its pages say it is off. Nothing is deleted; turn it back on any time."
      width="narrow"
    >
      <ModulesSettings initial={modules} canEdit={can(ctx, { organization: ["update"] })} />
    </SettingsPage>
  );
}

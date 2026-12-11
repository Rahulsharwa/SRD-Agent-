import { OrganizationIntelligence } from "@/components/settings/OrganizationIntelligence";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { approvedOrganizationProfile, organizationProfileHistory } from "@/lib/organization-intelligence/store";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "Organization intelligence" };

export default async function Page() {
  const ctx = await requirePageOrgContext();
  const allowed = can(ctx, { aiSettings: ["manage"] });
  const data = allowed ? await runInOrganization(ctx.organizationId, () =>
    Promise.all([approvedOrganizationProfile(), organizationProfileHistory()]),
  ) : null;
  return (
    <SettingsPage title="Organization intelligence" description="Maintain approved company, sales, and communication knowledge for your agents.">
      {data ? <OrganizationIntelligence key={ctx.organizationId} current={data[0]} revisions={data[1]} organizationName={ctx.organizationName} />
        : <p className="text-paragraph-sm text-text-sub-600">An organization owner or admin can manage this profile.</p>}
    </SettingsPage>
  );
}

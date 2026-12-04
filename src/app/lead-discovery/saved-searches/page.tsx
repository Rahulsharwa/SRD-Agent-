import { LeadDiscovery } from "@/components/v2/LeadDiscovery";
import { requirePageOrgContext } from "@/lib/auth/context";
import { runInOrganization } from "@/lib/tenancy/scope";
import { discoveryHistory, discoverySources } from "@/lib/v2/discovery-store";

export const metadata = { title: "Saved discovery searches" };

export default async function Page() {
  const ctx = await requirePageOrgContext();
  const [history, sources] = await runInOrganization(ctx.organizationId, () => Promise.all([discoveryHistory(), discoverySources()]));
  return <LeadDiscovery key={ctx.organizationId} initial={history} sources={sources} />;
}

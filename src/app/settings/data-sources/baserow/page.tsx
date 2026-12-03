import { BaserowConfiguration } from "@/components/v2/BaserowConfiguration";
import { ProviderPage } from "@/components/v2/ProviderPages";

export const metadata = { title: "Baserow" };

export default function Page() {
  return (
    <ProviderPage title="Baserow" description="Select the business-data workspace and table used by Imported Leads CRM." keys={["baserow"]}>
      {([status]) => <BaserowConfiguration key={status.key} status={status} />}
    </ProviderPage>
  );
}

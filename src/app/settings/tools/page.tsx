import { ApifyConfiguration } from "@/components/v2/ApifyConfiguration";
import { ProviderCard } from "@/components/v2/ProviderCard";
import { ProviderPage } from "@/components/v2/ProviderPages";
import { TOOL_KEYS } from "@/lib/v2/providers";

export const metadata = { title: "Tools" };

export default function Page() {
  return (
    <ProviderPage title="Tools" description="Connect the services you plan to use for lead discovery, enrichment, and verification." keys={TOOL_KEYS}>
      {(statuses) => (
        <div className="grid max-w-3xl gap-4">
          {statuses.map((status) => status.key === "apify"
            ? <ApifyConfiguration key={status.key} status={status} />
            : <ProviderCard key={status.key} initial={status} />)}
        </div>
      )}
    </ProviderPage>
  );
}

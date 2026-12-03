import Link from "next/link";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { buttonClass } from "@/components/v2/controls";
import { getByokSettings } from "@/lib/ai/byok";
import { getAiConnection } from "@/lib/ai/connections";
import { requirePageOrgContext } from "@/lib/auth/context";
import { listPlatformStatus } from "@/lib/platform/credentials";
import { runInOrganization } from "@/lib/tenancy/scope";
import { schedulingSettings } from "@/lib/scheduling/settings";
import { providerStatus } from "@/lib/v2/provider-config";
import { PROVIDERS, type ProviderKey } from "@/lib/v2/providers";

const configuredProviders: { key: ProviderKey; href: string }[] = [
  { key: "emailit", href: "/settings/email-providers" },
  { key: "baserow", href: "/settings/data-sources/baserow" },
  ...(["apify", "signalhire", "emailverify"] as const).map((key) => ({ key, href: "/settings/tools" })),
];

export const metadata = { title: "Integrations" };

export default async function Page() {
  const ctx = await requirePageOrgContext();
  const cards = await runInOrganization(ctx.organizationId, async () => {
    const [ai, platforms, providers, scheduling] = await Promise.all([
      getByokSettings(), listPlatformStatus(), Promise.all(configuredProviders.map(({ key }) => providerStatus(key))), schedulingSettings(),
    ]);
    const account = ai.connectionId ? await getAiConnection(ai.connectionId) : null;
    return [
      { title: "OpenRouter", state: account?.verified ? "Verified" : "Not connected", href: "/settings/ai" },
      { title: "Google Workspace / Gmail", state: platforms.some(({ key, connected }) => key === "google" && connected) ? "Connected" : "Not connected", href: "/settings/email-connection" },
      { title: "Calendly", state: scheduling.config.calendlyConnected ? "Active Scheduling Provider: Calendly" : "Not connected", href: "/settings/scheduling" },
      { title: "Google Calendar", state: scheduling.provider === "calendly" ? "Inactive — Calendly Priority" : scheduling.config.googleAuthorized ? "Active scheduling provider" : "Not authorized", href: "/settings/scheduling" },
      ...configuredProviders.map(({ key, href }, index) => ({
        title: PROVIDERS[key].name, href,
        state: providers[index].check?.ok ? "Connected" : providers[index].configured ? "Saved · verify connection" : "Not connected",
      })),
    ];
  });
  return <SettingsPage title="Integrations" description="Review connections and open the settings for each provider.">
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {cards.map((card) => <section key={card.title} className="space-y-2 rounded-xl border border-stroke-soft-200 p-4">
        <h3 className="text-label-md">{card.title}</h3>
        <p className="text-paragraph-sm text-text-sub-600">{card.state}</p>
        {card.href && <Link href={card.href} className={buttonClass}>Open settings</Link>}
      </section>)}
    </div>
  </SettingsPage>;
}

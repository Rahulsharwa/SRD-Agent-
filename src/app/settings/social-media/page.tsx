import { SettingsPage } from "@/components/settings/SettingsPage";
import { Callout } from "@/components/settings/SettingsKit";
import { SocialSettings } from "@/components/social/SocialSettings";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { listAccounts } from "@/lib/social/accounts.server";
import { connectionStatus, loadSocialSettings } from "@/lib/social/settings.server";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "Social Media" };
export const dynamic = "force-dynamic";

type Search = Promise<{ connect?: string }>;

export default async function Page({ searchParams }: { searchParams: Search }) {
  const ctx = await requirePageOrgContext();
  const canManage = can(ctx, { integrations: ["manage"] });
  const { connect } = await searchParams;
  const initial = canManage
    ? await runInOrganization(ctx.organizationId, async () => {
      const [baserow, zernio, settings, accounts] = await Promise.all([connectionStatus("baserow"), connectionStatus("zernio"), loadSocialSettings(), listAccounts()]);
      return { baserow, zernio, settings, accounts };
    })
    : null;
  return (
    <SettingsPage
      title="Social Media"
      description="Read n8n's social content from Baserow, approve it, and publish it through Zernio to the accounts you connect."
    >
      {initial ? (
        <SocialSettings initial={initial} connectResult={connect ?? null} />
      ) : (
        <Callout tone="info">Only owners and admins can manage the Social Media connections and accounts.</Callout>
      )}
    </SettingsPage>
  );
}

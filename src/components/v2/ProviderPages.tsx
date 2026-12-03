import { Fragment, type ReactNode } from "react";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { runInOrganization } from "@/lib/tenancy/scope";
import { providerStatus } from "@/lib/v2/provider-config";
import type { ProviderKey, ProviderStatus } from "@/lib/v2/providers";

export async function ProviderPage({
  title, description, keys, children,
}: {
  title: string; description: string; keys: readonly ProviderKey[]; children: (statuses: ProviderStatus[]) => ReactNode;
}) {
  const ctx = await requirePageOrgContext();
  const allowed = can(ctx, { integrations: ["manage"] });
  const statuses = allowed
    ? await runInOrganization(ctx.organizationId, () => Promise.all(keys.map(providerStatus)))
    : [];

  return (
    <SettingsPage title={title} description={description}>
      {allowed ? <Fragment key={ctx.organizationId}>{children(statuses)}</Fragment> : (
        <p className="rounded-xl border border-stroke-soft-200 bg-bg-weak-50 p-4 text-paragraph-sm text-text-sub-600">
          An organization owner or admin can manage these connections.
        </p>
      )}
    </SettingsPage>
  );
}

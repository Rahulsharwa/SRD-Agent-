import Link from "next/link";
import { RiArrowLeftLine } from "@remixicon/react";
import { SocialAnalytics } from "@/components/social/SocialAnalytics";
import { SocialHeader } from "@/components/social/SocialHeader";
import { requirePageOrgContext } from "@/lib/auth/context";
import { socialAnalyticsOverview } from "@/lib/social/analytics.server";
import { isConnected } from "@/lib/social/settings.server";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "Social analytics" };
export const dynamic = "force-dynamic";

export default async function Page() {
  const ctx = await requirePageOrgContext();
  const { data, zernio } = await runInOrganization(ctx.organizationId, async () => ({
    data: await socialAnalyticsOverview(),
    zernio: await isConnected("zernio"),
  }));
  return (
    <div className="mx-auto w-full max-w-[1200px] px-4 py-5 sm:px-6 sm:py-6 lg:px-8">
      <Link href="/analytics" className="relative after:absolute after:-inset-y-1 after:inset-x-0 after:content-[''] mb-3 inline-flex items-center gap-1 text-label-sm text-text-sub-600 hover:text-text-strong-950">
        <RiArrowLeftLine className="size-4" aria-hidden /> Analytics
      </Link>
      <SocialHeader title="Social analytics" description="Likes, comments, views, reach, impressions, shares, saves and clicks for the posts published from here, as Zernio reports them." active="/analytics/social" />
      <SocialAnalytics data={data} canRefresh={zernio} />
    </div>
  );
}

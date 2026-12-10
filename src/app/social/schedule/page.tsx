import { and, asc, eq } from "drizzle-orm";
import { ScheduleEditor, type ReservedSlot } from "@/components/social/ScheduleEditor";
import { SocialHeader } from "@/components/social/SocialHeader";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { db } from "@/lib/db";
import { socialAccounts, socialDispatches } from "@/lib/social/schema";
import { loadSocialSettings } from "@/lib/social/settings.server";
import { inOrg, runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "Schedule & Auto Post" };
export const dynamic = "force-dynamic";

export default async function Page() {
  const ctx = await requirePageOrgContext();
  const canManage = can(ctx, { integrations: ["manage"] });
  const { schedule, reserved } = await runInOrganization(ctx.organizationId, async () => {
    const settings = await loadSocialSettings();
    const rows = await db
      .select({ id: socialDispatches.id, scheduledFor: socialDispatches.scheduledFor, platform: socialDispatches.platform, snapshot: socialDispatches.snapshot, displayName: socialAccounts.displayName, username: socialAccounts.username, zernioAccountId: socialAccounts.zernioAccountId })
      .from(socialDispatches)
      .innerJoin(socialAccounts, eq(socialAccounts.id, socialDispatches.socialAccountId))
      .where(and(inOrg(socialDispatches), eq(socialDispatches.status, "scheduled")))
      .orderBy(asc(socialDispatches.scheduledFor))
      .limit(100);
    const reserved: ReservedSlot[] = rows.filter((r) => r.scheduledFor).map((r) => ({
      id: r.id, scheduledFor: r.scheduledFor!.toISOString(), platform: r.platform,
      accountLabel: r.displayName || r.username || r.zernioAccountId, title: r.snapshot.title,
    }));
    return { schedule: settings.schedule, reserved };
  });
  return (
    <>
      <SocialHeader title="Schedule & Auto Post" description="When approved posts go out. Defaults to 10:00 and 18:00 India time, with auto-posting off." active="/social/schedule" />
      <ScheduleEditor initial={schedule} canManage={canManage} reserved={reserved} />
    </>
  );
}

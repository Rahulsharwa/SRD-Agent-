import Link from "next/link";
import { Callout } from "@/components/settings/SettingsKit";
import { PostsBoard } from "@/components/social/PostsBoard";
import { SocialHeader } from "@/components/social/SocialHeader";
import { requirePageOrgContext } from "@/lib/auth/context";
import { listAccounts } from "@/lib/social/accounts.server";
import { listPosts } from "@/lib/social/posts.server";
import { safeMessage } from "@/lib/social/redact";
import { baserowClient, loadSocialSettings } from "@/lib/social/settings.server";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "Posts" };
export const dynamic = "force-dynamic";

export default async function Page() {
  const ctx = await requirePageOrgContext();
  const data = await runInOrganization(ctx.organizationId, async () => {
    const [baserow, settings, accounts] = await Promise.all([baserowClient(), loadSocialSettings(), listAccounts()]);
    if (!baserow || !settings.tableId) return { kind: "setup" as const };
    try {
      return { kind: "ok" as const, page: await listPosts(baserow), accounts, schedule: settings.schedule };
    } catch (error) {
      return { kind: "error" as const, message: safeMessage(error) };
    }
  });

  return (
    <>
      <SocialHeader title="Posts" description="Content n8n wrote to Baserow. Review each post, choose where it goes, and follow it through publishing." active="/social/posts" />
      {data.kind === "setup" ? (
        <Callout tone="info" title="Connect Baserow first">
          Choose the Baserow content table in <Link className="underline" href="/settings/social-media">Settings → Social Media</Link> to see posts here.
        </Callout>
      ) : data.kind === "error" ? (
        <Callout tone="error" title="Could not read Baserow">
          {data.message} Nothing was changed; scheduled posts keep their place and publish once Baserow answers again.
        </Callout>
      ) : (
        <PostsBoard initial={data.page} accounts={data.accounts} timeZone={data.schedule.timeZone} autoPost={data.schedule.autoPost} />
      )}
    </>
  );
}

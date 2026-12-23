import AddMailboxButton from "@/components/outreach/AddMailboxButton";
import MailboxesPageClient from "@/components/outreach/MailboxesPageClient";
import { RequiresPlatform } from "@/components/settings/RequiresPlatform";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { requirePageOrgContext } from "@/lib/auth/context";
import { runInOrganization } from "@/lib/tenancy/scope";
import { listMailboxes } from "@/lib/outreach/mailboxes";
import { channelRules } from "@/lib/channels/rules.server";
import { isPlatformConnected } from "@/lib/platform/credentials";

export const dynamic = "force-dynamic";

export const metadata = { title: "Email accounts" };

export default async function EmailAccountsPage() {
  const ctx = await requirePageOrgContext();
  const [mailboxes, rules, google] = await runInOrganization(ctx.organizationId,
    () => Promise.all([listMailboxes(), channelRules("email"), isPlatformConnected("google")]));
  const list = <MailboxesPageClient mailboxes={mailboxes} sendGapMinutes={rules.sendGapMinutes} />;
  return (
    <SettingsPage
      title="Email accounts"
      description="The senders outreach campaigns send from, with their daily limits and hours."
      actions={google ? <AddMailboxButton /> : null}
    >
      {/* Emailit senders are listed (and their daily limits set) without Google Workspace; only adding a Gmail mailbox needs it. */}
      {google || mailboxes.length ? list : <RequiresPlatform platform="google">{list}</RequiresPlatform>}
    </SettingsPage>
  );
}

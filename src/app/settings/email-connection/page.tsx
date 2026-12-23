import { ConnectionSettingsPage } from "@/components/settings/ChannelSettingsPages";

export const metadata = { title: "Email connection" };
export const dynamic = "force-dynamic";

export default function Page() {
  return (
    <ConnectionSettingsPage
      platforms={[
        { platform: "google" },
        { platform: "calcom", note: "Optional. Turns {{booking_link}} in a CRM message into your booking page and tells the CRM when a lead books.", webhookUrl: true },
      ]}
      comingSoon={[
        {
          name: "Microsoft Outlook",
          description: "Send and read email from Microsoft 365 and Outlook mailboxes, connected through Microsoft Azure.",
          iconUrl: "/Integrations - Icon/microsoft.svg",
          enables: ["Outlook mailboxes", "email campaigns", "inbox sync"],
        },
      ]}
      title="Email connection"
      description="The Google Workspace service account that sends and reads Gmail for every mailbox in Email → Accounts, and Cal.com for booking links. Microsoft Outlook is coming soon."
    />
  );
}

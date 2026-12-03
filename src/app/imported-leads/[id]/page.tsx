import Link from "next/link";
import { notFound } from "next/navigation";
import { LeadDetails } from "@/components/imported-leads/LeadDetails";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { buttonClass } from "@/components/v2/controls";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { tableId } from "@/lib/imported-leads/config";

export const metadata = { title: "Imported Lead Details" };

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const context = await requirePageOrgContext();
  const id = tableId.safeParse((await params).id);
  if (!id.success) notFound();
  return <SettingsPage title="Lead Details" description="Review the contact, research, and outreach eligibility." actions={<Link href="/imported-leads" className={buttonClass}>Back to leads</Link>}>
    <LeadDetails key={`${context.organizationId}:${id.data}`} id={id.data}
      canEdit={can(context, { integrations: ["manage"] })} canResearch={can(context, { aiSettings: ["manage"] })} />
  </SettingsPage>;
}

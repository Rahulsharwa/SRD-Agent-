import { notFound } from "next/navigation";
import { LeadDetails } from "@/components/imported-leads/LeadDetails";
import { PageContainer, PageHeader } from "@/components/page/PageHeader";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { tableId } from "@/lib/imported-leads/config";

export const metadata = { title: "Imported Lead Details" };

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const context = await requirePageOrgContext();
  const id = tableId.safeParse((await params).id);
  if (!id.success) notFound();
  return <PageContainer><PageHeader title="Lead Details" description="Review the contact, research, and outreach eligibility." back={{ href: "/imported-leads", label: "Imported leads" }} />
    <div className="mt-6">
    <LeadDetails key={`${context.organizationId}:${id.data}`} id={id.data}
      canEdit={can(context, { integrations: ["manage"] })} canResearch={can(context, { aiSettings: ["manage"] })} />
  </div></PageContainer>;
}

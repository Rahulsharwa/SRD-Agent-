import Link from "next/link";
import { ImportedLeads } from "@/components/imported-leads/ImportedLeads";
import { PageContainer, PageHeader } from "@/components/page/PageHeader";
import { buttonClass } from "@/components/v2/controls";
import { can, requirePageOrgContext } from "@/lib/auth/context";

export const metadata = { title: "Imported Leads CRM" };

export default async function Page({ searchParams }: { searchParams: Promise<{ view?: string }> }) {
  const context = await requirePageOrgContext();
  const queue = (await searchParams).view === "research";
  return (
    <PageContainer><PageHeader title={queue ? "Lead Research" : "Imported Leads CRM"}
      description={queue ? "Research imported contacts and review partial or failed runs." : "Manage and qualify imported contacts stored in Baserow."}
      actions={<Link className={buttonClass} href={queue ? "/imported-leads" : "/imported-leads?view=research"}>
        {queue ? "View all leads" : "Research queue"}
      </Link>} />
      <div className="mt-6">
      <ImportedLeads key={`${context.organizationId}:${queue}`} queue={queue}
        canImport={can(context, { integrations: ["manage"] })} canResearch={can(context, { aiSettings: ["manage"] })}
        viewKey={`imported-leads:${context.organizationId}:${context.userId}:${queue ? "research" : "all"}`} />
    </div></PageContainer>
  );
}

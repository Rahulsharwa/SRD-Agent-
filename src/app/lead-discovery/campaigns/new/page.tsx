import { notFound } from "next/navigation";
import { PageContainer, PageHeader } from "@/components/page/PageHeader";
import { DiscoveryEditor } from "@/components/discovery/Editor";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { discoveryMethod, initialConfiguration, methodInfo } from "@/lib/discovery/config";

export const metadata = { title: "New discovery campaign" };

export default async function Page({ searchParams }: { searchParams: Promise<{ method?: string }> }) {
  const org = await requirePageOrgContext();
  const method = discoveryMethod.safeParse((await searchParams).method);
  if (!method.success || !can(org, { integrations: ["manage"] })) notFound();
  return <PageContainer className="max-w-4xl space-y-5">
    <PageHeader title={methodInfo[method.data].label} description={method.data === "keyword" ? "Organization ICP → Keywords → Google SERP → LinkedIn profiles" : methodInfo[method.data].description}
      back={{ href: "/lead-discovery", label: "Lead Discovery" }} />
    <DiscoveryEditor initial={initialConfiguration(method.data)} canEdit />
  </PageContainer>;
}

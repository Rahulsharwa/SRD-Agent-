import { notFound } from "next/navigation";
import { PageContainer, PageHeader } from "@/components/page/PageHeader";
import { Callout } from "@/components/settings/SettingsKit";
import { DiscoveryEditor } from "@/components/discovery/Editor";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { discoveryMethod, initialConfiguration, methodInfo } from "@/lib/discovery/config";

export const metadata = { title: "New discovery campaign" };

export default async function Page({ searchParams }: { searchParams: Promise<{ method?: string }> }) {
  const org = await requirePageOrgContext();
  // No method in the URL (a bookmark, a typed address) means the main path: keyword.
  const method = discoveryMethod.safeParse((await searchParams).method ?? "keyword");
  if (!method.success) notFound();
  if (!can(org, { integrations: ["manage"] })) {
    return <PageContainer className="max-w-4xl space-y-5">
      <PageHeader title="New discovery campaign" back={{ href: "/lead-discovery", label: "Lead Discovery" }} />
      <Callout tone="info">Only owners and admins can create discovery campaigns. Ask one of them to set it up, or open an existing campaign from Lead Discovery.</Callout>
    </PageContainer>;
  }
  return <PageContainer className="max-w-4xl space-y-5">
    <PageHeader title={methodInfo[method.data].label} description={method.data === "keyword" ? "Organization ICP → Keywords → Google SERP → LinkedIn profiles" : methodInfo[method.data].description}
      back={{ href: "/lead-discovery", label: "Lead Discovery" }} />
    <DiscoveryEditor initial={initialConfiguration(method.data)} canEdit />
  </PageContainer>;
}

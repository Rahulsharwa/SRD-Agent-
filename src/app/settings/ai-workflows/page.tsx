import { SettingsPage } from "@/components/settings/SettingsPage";
import { WorkflowEditor } from "@/components/v2/workflows/WorkflowEditor";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { runInOrganization } from "@/lib/tenancy/scope";
import { AGENTS, type AgentId, type WorkflowDocument } from "@/lib/v2/workflow";
import { workflowDocument } from "@/lib/v2/workflow-store";

export const metadata = { title: "AI agents and workflows" };

export default async function Page() {
  const ctx = await requirePageOrgContext();
  const allowed = can(ctx, { aiSettings: ["manage"] });
  const documents = allowed ? await runInOrganization(ctx.organizationId, async () => Object.fromEntries(
    await Promise.all(AGENTS.map(async ({ id }) => [id, await workflowDocument(id)] as const)),
  ) as Record<AgentId, WorkflowDocument>) : null;

  return (
    <SettingsPage title="AI agents and workflows" description="Design, review, and version the three SDR workflows. Publishing saves the configuration for future use.">
      {documents ? <WorkflowEditor key={ctx.organizationId} documents={documents} /> : (
        <p className="rounded-xl border border-stroke-soft-200 bg-bg-weak-50 p-4 text-paragraph-sm text-text-sub-600">
          An organization owner or admin can manage workflows.
        </p>
      )}
    </SettingsPage>
  );
}

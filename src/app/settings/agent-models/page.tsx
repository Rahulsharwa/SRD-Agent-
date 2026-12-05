import Link from "next/link";
import { AgentModelsEditor } from "@/components/settings/AgentModelsEditor";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { AGENT_MODEL_ROLES, agentModelRole, type AgentModelRole } from "@/lib/agent-models/config";
import { agentModelChoices, agentModelHistory, type AgentModelHistory } from "@/lib/agent-models/store";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "AI Models" };

export default async function Page({ searchParams }: { searchParams: Promise<{ agent?: string }> }) {
  const initialRole = agentModelRole.safeParse((await searchParams).agent).data ?? "research";
  const ctx = await requirePageOrgContext();
  const available = can(ctx, { aiSettings: ["manage"] });
  const data = available ? await runInOrganization(ctx.organizationId, async () => {
    const roles = Object.keys(AGENT_MODEL_ROLES) as AgentModelRole[];
    const [models, history] = await Promise.all([
      agentModelChoices().catch(() => null),
      Promise.all(roles.map(async (role) => [role, await agentModelHistory(role)] as const)),
    ]);
    return { models, history: Object.fromEntries(history) as Record<AgentModelRole, AgentModelHistory> };
  }) : null;
  return (
    <SettingsPage title="AI Models" description="Configure and test model choices for each agent.">
      {data ? (
        <>
          {data.models === null && <p className="mb-3 text-paragraph-sm text-error-base">The OpenRouter catalogue could not be loaded. Reload to retry.</p>}
          {data.models?.length === 0 && <p className="mb-3 text-paragraph-sm text-text-sub-600">Enable a tool-capable model in <Link className="text-primary-base underline" href="/settings/ai">AI provider</Link>.</p>}
          <AgentModelsEditor key={[ctx.organizationId, initialRole].join(":")} initialRole={initialRole} models={data.models ?? []} history={data.history} />
        </>
      ) : <p className="text-paragraph-sm text-text-sub-600">An owner or admin can manage AI models.</p>}
    </SettingsPage>
  );
}

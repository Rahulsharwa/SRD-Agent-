import Link from "next/link";
import { Callout } from "@/components/settings/SettingsKit";
import { AgentPromptEditor } from "@/components/settings/AgentPromptEditor";
import { PageContainer, PageHeader } from "@/components/page/PageHeader";
import { buttonClass } from "@/components/v2/controls";
import { agentDisplayName, agentIdSchema, modelRoleFor } from "@/lib/agent-prompts/config";
import { currentPublishedPrompt, promptWorkspace } from "@/lib/agent-prompts/store";
import { isV2Agent } from "@/lib/agent-prompts/v2/agents";
import { agentModelSettings } from "@/lib/agent-models/store";
import { getByokSettings } from "@/lib/ai/byok";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { runInOrganization } from "@/lib/tenancy/scope";
import { approvedOrganizationProfile } from "@/lib/organization-intelligence/store";

export const metadata = { title: "Agent Workflows" };

const CAMPAIGN_PIPELINE = ["v2Research", "v2Sequence", "v2Reply"] as const;

export default async function Page({ searchParams }: { searchParams: Promise<{ agent?: string }> }) {
  const ctx = await requirePageOrgContext();
  const parsed = agentIdSchema.safeParse((await searchParams).agent);
  const agent = parsed.success ? parsed.data : "v2Sequence";
  const allowed = can(ctx, { aiSettings: ["manage"] });
  const data = allowed ? await runInOrganization(ctx.organizationId, () =>
    Promise.all([promptWorkspace(agent), agentModelSettings(modelRoleFor(agent)), agentModelSettings("configurator"), getByokSettings(), approvedOrganizationProfile(),
      // The campaign pipeline: plan, write, answer. First touch and Follow-up are retired (the Sequence writer writes every email).
      isV2Agent(agent) ? Promise.all(CAMPAIGN_PIPELINE.map(async (id) => ({ agent: id, label: agentDisplayName(id), published: (await currentPublishedPrompt(id))?.version ?? null }))) : undefined]),
  ) : null;
  return (
    <PageContainer><PageHeader title="Agent Workflows" description="Configure prompts and test results in the sandbox before publishing."
      actions={<Link href={agent === "discovery" ? "/settings/agent-models?agent=discovery" : "/settings/agent-models"} className={buttonClass}>AI models</Link>} />
      <div className="mt-6">
      {data ? <AgentPromptEditor key={`${ctx.organizationId}-${agent}`} agent={agent} initial={data[0]}
        agentModel={(data[1].primary ?? data[3].defaultModel)?.modelId ?? null}
        configuratorModel={(data[2].primary ?? data[3].defaultModel)?.modelId ?? null} profileVersion={data[4]?.version ?? null} pipeline={data[5]} />
        : <Callout tone="info">Only an organization owner or admin can configure agent prompts.</Callout>}
    </div></PageContainer>
  );
}

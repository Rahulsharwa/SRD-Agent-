/**
 * Seeds the approved V2.0 prompts (14 Dec 2026) into an organization's four
 * V2 agent slots as new DRAFT versions. It never approves or publishes: an
 * owner or admin reviews, approves and publishes them in Agent Workflows,
 * and whatever is published stays live until then.
 *
 *   bun run scripts/seed-agent-prompts-v2.ts --org <organization id>            # dry run
 *   bun run scripts/seed-agent-prompts-v2.ts --org <organization id> --apply
 *
 * The ProTechSavvy organization receives the package text verbatim; every
 * other organization receives it tenant-neutral (v2PackagePrompt). A slot
 * whose latest version already holds the same text is skipped, so re-running
 * is safe.
 */
import { SQL } from "bun";
import { V2_AGENT_IDS, v2PackagePrompt } from "../src/lib/agent-prompts/v2/agents";
import { promptDraft } from "../src/lib/agent-prompts/config";

const args = process.argv.slice(2);
const organizationId = args[args.indexOf("--org") + 1];
const apply = args.includes("--apply");
if (!args.includes("--org") || !/^[0-9a-f-]{36}$/i.test(organizationId ?? "")) throw new Error("Pass --org <organization id>.");
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");

const sql = new SQL(process.env.DATABASE_URL, { max: 1, tls: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false } });
try {
  const [organization] = await sql`SELECT id, name FROM organizations WHERE id = ${organizationId}`;
  if (!organization) throw new Error("No such organization.");
  console.log(`${apply ? "Seeding" : "Dry run for"} ${organization.name} (${organization.id})`);
  for (const agent of V2_AGENT_IDS) {
    const prompt = v2PackagePrompt(agent, organization.name);
    const draft = promptDraft.parse({ ...prompt, summary: "V2.0 package prompt (14 Dec 2026)" });
    const [latest] = await sql`
      SELECT version, system_prompt, user_prompt FROM agent_prompt_versions
      WHERE organization_id = ${organization.id} AND agent = ${agent} ORDER BY version DESC LIMIT 1`;
    if (latest && latest.system_prompt === draft.systemPrompt && latest.user_prompt === draft.userPrompt) {
      console.log(`  ${agent}: v${latest.version} already holds this text — skipped`);
      continue;
    }
    const version = (latest?.version ?? 0) + 1;
    if (apply) {
      await sql`
        INSERT INTO agent_prompt_versions (organization_id, agent, version, system_prompt, user_prompt, summary)
        VALUES (${organization.id}, ${agent}, ${version}, ${draft.systemPrompt}, ${draft.userPrompt}, ${draft.summary})
        ON CONFLICT DO NOTHING`;
    }
    console.log(`  ${agent}: ${apply ? "created" : "would create"} draft v${version} (${draft.systemPrompt.length.toLocaleString("en-US")} characters, not published)`);
  }
} finally {
  await sql.close();
}

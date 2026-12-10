import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { addDiscoveryProspectToCrm } from "@/lib/crm/records";
import { ensureCrmDefaults } from "@/lib/crm/defaults";
import { db } from "@/lib/db";
import { reserveIdentity } from "@/lib/discovery/execution/identity";
import { checkpoint } from "@/lib/discovery/execution/store";
import { parseSerpPage, serpRequest } from "@/lib/discovery/serp";
import { upsertPerson } from "@/lib/leads/records";
import { runInOrganization } from "@/lib/tenancy/scope";
import { loadProviderConnection } from "@/lib/v2/provider-config";
import type { KeywordSpec } from "@/lib/discovery/keyword";

const [campaignId, revisionArg, ...ids] = process.argv.slice(2);
const revision = Number(revisionArg);
if (!/^[0-9a-f-]{36}$/i.test(campaignId ?? "") || !Number.isSafeInteger(revision) || revision < 1 ||
    !ids.length || ids.some(id => !/^[a-zA-Z0-9]+$/.test(id)) || new Set(ids).size !== ids.length) {
  throw new Error("Specify a campaign UUID, approved revision and ordered Apify run IDs.");
}

const [campaign] = await db.execute<{organization_id: string; keywords: KeywordSpec[]}>(sql`
  SELECT c.organization_id, v.config->'keywords' AS keywords FROM discovery_campaigns c
  JOIN discovery_config_versions v ON v.organization_id=c.organization_id AND v.campaign_id=c.id AND v.revision=c.revision
  WHERE c.id=${campaignId} AND c.revision=${revision} AND c.approved_revision=${revision}`);
if (!campaign?.keywords?.[0]) throw new Error("Approved campaign keyword unavailable.");
const org = campaign.organization_id;
const query = serpRequest(campaign.keywords[0], 1).keyword;
const digest = createHash("sha256").update(ids.join(":")).digest("hex");
const requestKey = [digest.slice(0,8),digest.slice(8,12),digest.slice(12,16),digest.slice(16,20),digest.slice(20,32)].join("-");

await runInOrganization(org, async () => {
  const token = (await loadProviderConnection("apify"))?.secret;
  if (!token) throw new Error("Apify connection unavailable.");
  async function get(path: string) {
    const response = await fetch("https://api.apify.com/v2/" + path, {
      headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error("Apify GET failed, HTTP " + response.status);
    return response.json();
  }

  const pages = await Promise.all(ids.map(async (id, index) => {
    const page = index + 1;
    const { data: run } = await get("actor-runs/" + id);
    if (run.status !== "SUCCEEDED" || run.id !== id || !/^[a-zA-Z0-9]+$/.test(run.defaultDatasetId) ||
        !/^[a-zA-Z0-9]+$/.test(run.defaultKeyValueStoreId)) throw new Error("Run unavailable: " + id);
    const input = await get("key-value-stores/" + run.defaultKeyValueStoreId + "/records/INPUT");
    if (input.keyword !== query || input.page !== page) throw new Error("Run input does not match the approved batch: " + id);
    const result = parseSerpPage(await get("datasets/" + run.defaultDatasetId + "/items?limit=2"), page);
    if (result.state !== "covered") throw new Error("Cannot verify page " + page + ": " + result.reason);
    return { id, page, result, micros: typeof run.usageTotalUsd === "number" ? Math.round(run.usageTotalUsd * 1_000_000) : null };
  }));
  await ensureCrmDefaults();
  const report = await db.transaction(async tx => {
    const [current] = await tx.execute(sql`SELECT 1 FROM discovery_campaigns WHERE organization_id=${org}
      AND id=${campaignId} AND revision=${revision} AND approved_revision=${revision} FOR UPDATE`);
    if (!current) throw new Error("Campaign revision changed during recovery.");
    const [run] = await tx.execute<{id: string}>(sql`INSERT INTO discovery_executions
      (organization_id, campaign_id, revision, request_key, mode, status)
      VALUES (${org}, ${campaignId}, ${revision}, ${requestKey}, 'live_recovery', 'completed')
      ON CONFLICT (organization_id,campaign_id,request_key) DO NOTHING RETURNING id`);
    await tx.execute(sql`UPDATE discovery_campaigns SET discovery_status='completed'
      WHERE organization_id=${org} AND id=${campaignId}`);
    if (!run) return { alreadyRecovered: true };
    const [batch] = await tx.execute<{id: string}>(sql`INSERT INTO discovery_batches
      (organization_id, execution_id, position, source_ref, reference, candidate, status, disposition, settled_micros)
      VALUES (${org}, ${run.id}, 1, 'keyword:1', ${query}, '{}'::jsonb, 'completed', 'live_results_recovered',
      ${pages.every(p=>p.micros!==null)?pages.reduce((sum,p)=>sum+(p.micros??0),0):null}) RETURNING id`);
    const saved = new Set<string>();
    let crmCreated = 0, excluded = 0;
    for (const { id, page, result, micros } of pages) {
      for (const url of new Set(result.profiles)) {
        const identity = await reserveIdentity(tx, { profileUrl: url }, batch.id);
        const eligible = identity.identityId && ["eligible", "existing", "duplicate"].includes(identity.disposition);
        const first = eligible && !saved.has(url);
        if (first) {
          const person = await upsertPerson(tx, { source: "lead_discovery", linkedinUrl: url,
            raw: { discoveryCampaignId: campaignId, discoveryRunId: id } });
          const crm = await addDiscoveryProspectToCrm(tx, { personId: person.id, campaignId, executionId: run.id });
          if (crm.created) crmCreated++;
          await tx.execute(sql`UPDATE discovery_identities SET person_id=${person.id} WHERE organization_id=${org} AND id=${identity.identityId}`);
          saved.add(url);
        } else if (!eligible) excluded++;
        const key = createHash("sha256").update(url).digest("hex");
        await tx.execute(sql`INSERT INTO discovery_attributions (organization_id,execution_id,source_ref,reference,identity_id,disposition)
          VALUES (${org},${run.id},${"keyword:1:"+page+":"+key},${eligible?url:null},${identity.identityId},
          ${first?"profile_saved":eligible?"duplicate":identity.disposition})`);
      }
      await checkpoint(tx, run.id, "live_page_recovered", { batchId: batch.id, details: { page, providerRunId: id, returned: result.returned, costMicros: micros } });
    }
    await checkpoint(tx, run.id, "live_results_recovered", { batchId: batch.id, details: { profiles: saved.size, crmCreated, excluded } });
    return { executionId: run.id, profiles: saved.size, crmCreated, excluded };
  });
  console.log(JSON.stringify(report));
});
process.exit(0);

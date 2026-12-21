/**
 * Lead Discovery: gives each discovered person with no company the one
 * SignalHire named (`linkCompany`), as the pipeline now does on enrichment.
 * Without it a campaign refuses to write to them ("no company").
 *
 * Run with:  bun --env-file=.env.local run --conditions=react-server scripts/backfill-discovery-companies.ts
 *
 * Re-runnable: only people whose company_id is still empty are touched.
 */
import { and, isNotNull, isNull, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { linkCompany } from "@/lib/discovery/pipeline/pipeline.server";
import { discoveryLeads } from "@/lib/discovery/pipeline/schema";
import { people } from "@/lib/leads/schema";
import { runInOrganization } from "@/lib/tenancy/scope";

async function main() {
  const rows = await db.select({ organizationId: discoveryLeads.organizationId, personId: discoveryLeads.personId, enrichment: discoveryLeads.enrichment })
    .from(discoveryLeads)
    .innerJoin(people, eq(people.id, discoveryLeads.personId))
    .where(and(isNotNull(discoveryLeads.enrichment), isNull(people.companyId)));
  let linked = 0;
  for (const row of rows) {
    if (!row.enrichment) continue;
    await runInOrganization(row.organizationId, () => linkCompany(row.personId, row.enrichment!));
    const [after] = await db.select({ companyId: people.companyId }).from(people).where(eq(people.id, row.personId));
    if (after?.companyId) linked += 1;
  }
  console.log(`${rows.length} discovered people without a company; ${linked} linked`);
  process.exit(0);
}

main().catch((error) => { console.error(error); process.exit(1); });

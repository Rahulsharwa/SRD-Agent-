import { IntelligenceError } from "./errors";
import { syncCampaignLeadToBaserow } from "./crmSync";
import { outreachLeads } from "../schema";
import { inArray } from "drizzle-orm";
import "server-only";

import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { listPeoplePage, upsertPerson, withLeadTransaction } from "@/lib/leads/records";
import { addPeopleToEmailCampaign } from "@/lib/leads/campaignAssignments";
import { baserowConnection, toLead } from "@/lib/imported-leads/baserow";
import { normalizedEmail } from "@/lib/imported-leads/config";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { leadDiscoverySearches } from "@/lib/v2/schema";
import { EMPTY_SEARCH, type SearchCriteria } from "@/lib/v2/discovery";
import { getCampaign } from "../campaigns";

export const audienceFilter = z.object({
  q: z.string().trim().max(120).default(""),
  source: z.enum(["people", "baserow"]).default("people"),
  crmCategory: z.enum(["customer", "interested", "not_interested", "other"]).optional(),
  discovery: z.uuid().optional(),
  /** People an AI Keyword Discovery campaign found (they appear once their email is verified). */
  discoveryCampaign: z.uuid().optional(),
  tableRef: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  // People filters (listPeoplePage's criteria), each a contains-match.
  title: z.string().trim().max(120).optional(),
  industry: z.string().trim().max(120).optional(),
  company: z.string().trim().max(120).optional(),
  size: z.string().trim().max(60).optional(),
  country: z.string().trim().max(80).optional(),
  unassigned: z.enum(["true", "false"]).optional(),
});
type Filter = z.infer<typeof audienceFilter>;
const PAGE = 50;
export const MAX_AUDIENCE = 5000;

export async function audiencePage(filter: Filter, page: number) {
  if (filter.source === "baserow") {
    const connection = await baserowConnection();
    if (filter.tableRef && filter.tableRef !== connection.tableRef) throw new IntelligenceError("The Baserow source changed. Reload the audience.");
    const result = await connection.rows(connection.target, { page, size: PAGE, ...(filter.q ? { search: filter.q } : {}),
      include: "Name,Email,Company,Position" });
    return { total: result.count, pageSize: PAGE, tableRef: connection.tableRef, rows: result.results.map((raw) => {
      const row = toLead(raw);
      return { id: String(row.id), name: row.fields.Name, email: row.fields.Email, company: row.fields.Company };
    }) };
  }
  let criteria: SearchCriteria | undefined;
  if (filter.discovery) {
    const [search] = await db.select({ criteria: leadDiscoverySearches.criteria }).from(leadDiscoverySearches)
      .where(and(inOrg(leadDiscoverySearches), eq(leadDiscoverySearches.id, filter.discovery), eq(leadDiscoverySearches.kind, "saved")));
    if (!search) throw new IntelligenceError("Saved discovery search unavailable.");
    criteria = search.criteria;
  }
  const narrowing = { jobTitle: filter.title, industry: filter.industry, company: filter.company, size: filter.size, country: filter.country };
  if (Object.values(narrowing).some(Boolean)) {
    criteria = { ...EMPTY_SEARCH, ...criteria };
    for (const [key, value] of Object.entries(narrowing) as [keyof typeof narrowing, string | undefined][]) {
      // A saved search keeps its own value for a field; the filter fills the fields it leaves open.
      if (value && !criteria[key]) criteria[key] = value;
    }
  }
  const result = await listPeoplePage({ q: filter.q, discoveryCriteria: criteria, discoveryCampaignId: filter.discoveryCampaign, hasEmail: true, crmCategory: filter.crmCategory,
    campaignChannel: filter.unassigned === "true" ? "unassigned" : undefined,
    limit: PAGE, offset: (page - 1) * PAGE, sort: "created", direction: "asc" });
  return { total: result.total, pageSize: PAGE, rows: result.rows.map(({ person, company }) => ({
    id: person.id, name: person.fullName, email: person.email, company: company?.name, title: person.title,
  })) };
}

/**
 * The AI Keyword Discovery campaigns that found people, for the Audience
 * filter, and how many of their people are still waiting for an email
 * (enrich and verify not done): a person joins the list only with a verified
 * address. A paused pipeline carries its reason (e.g. SignalHire credits).
 */
export async function discoveryAudience() {
  const rows = await db.execute<{ id: string; name: string; paused: boolean; note: string | null; ready: number; waiting: number }>(sql`
    select c.id, c.name, c.pipeline_paused as paused, c.pipeline_note as note,
      count(*) filter (where p.email is not null)::int as ready,
      count(*) filter (where l.stage in ('enrich', 'verify') and p.email is null)::int as waiting
    from discovery_campaigns c
    join discovery_leads l on l.organization_id = c.organization_id and l.campaign_id = c.id
    join people p on p.organization_id = l.organization_id and p.id = l.person_id
    where c.organization_id = ${currentOrganizationId()}::uuid
    group by c.id order by max(l.created_at) desc limit 100`);
  const campaigns = [...rows].map((row) => ({ ...row, ready: Number(row.ready), waiting: Number(row.waiting) }));
  return { campaigns, waiting: campaigns.reduce((sum, row) => sum + row.waiting, 0) };
}

export async function addAudience(campaignId: string, filter: Filter, selection: { ids: string[] } | { all: true; except: string[] }) {
  if (!await getCampaign(campaignId)) throw new IntelligenceError("Campaign unavailable.");
  let ids: string[];
  if ("all" in selection) {
    const excluded = new Set(selection.except);
    const first = await audiencePage(filter, 1);
    const max = filter.source === "baserow" ? 200 : MAX_AUDIENCE;
    if (first.total > max) throw new IntelligenceError(`Narrow the search to ${max} matches or fewer.`);
    ids = first.rows.map((row) => row.id);
    for (let page = 2; page <= Math.ceil(first.total / PAGE); page += 1) {
      const result = await audiencePage(filter, page);
      ids.push(...result.rows.map((row) => row.id));
    }
    ids = [...new Set(ids)].filter((id) => !excluded.has(id));
  } else {
    ids = [...new Set(selection.ids)];
  }
  if (filter.source === "people") {
    if (ids.some((id) => !z.uuid().safeParse(id).success)) throw new IntelligenceError("Invalid person selection.");
    return addPeopleToEmailCampaign(campaignId, ids);
  }
  if (!filter.tableRef) throw new IntelligenceError("Reload and choose a Baserow audience first.");
  if (ids.length > 200) throw new IntelligenceError("Select at most 200 Imported Leads at a time.");
  const connection = await baserowConnection();
  if (filter.tableRef !== connection.tableRef) throw new IntelligenceError("The Baserow source changed. Reload the audience.");
  const personIds: string[] = [];
  let skippedMissingIdentity = 0;
  let skippedSuppressed = 0;
  for (const id of ids) {
    if (!/^[1-9]\d{0,10}$/.test(id)) throw new IntelligenceError("Invalid Imported Leads selection.");
    const row = await connection.row(Number(id));
    const email = normalizedEmail(row.fields.Email);
    if (!email) { skippedMissingIdentity += 1; continue; }
    if (["yes", "true", "opted out", "suppressed"].includes(row.fields["Contact Suppression"]?.toLowerCase().trim() ?? "")
      || /opt.out|unsubscrib/i.test(row.fields["Reply Status"] ?? "")) {
      skippedSuppressed += 1;
      continue;
    }
    const person = await withLeadTransaction((tx) => upsertPerson(tx, {
      email, fullName: row.fields.Name, title: row.fields.Position, linkedinUrl: row.fields["LinkedIn URL"],
      company: { name: row.fields.Company }, source: "campaign-baserow",
      raw: { campaignBaserow: { tableRef: connection.tableRef, rowId: row.id } },
    }));
    personIds.push(person.id);
  }
  const result = await addPeopleToEmailCampaign(campaignId, personIds);
  const linked = personIds.length ? await db.select({ id: outreachLeads.id }).from(outreachLeads)
    .where(and(eq(outreachLeads.campaignId, campaignId), inArray(outreachLeads.personId, personIds))) : [];
  // Source sync is independently repeatable from the campaign preview.
  let syncPending = 0;
  for (const item of linked) {
    await syncCampaignLeadToBaserow(campaignId, item.id).catch(() => { syncPending += 1; });
  }
  return { ...result, syncPending, requested: ids.length, skippedMissingIdentity: result.skippedMissingIdentity + skippedMissingIdentity,
    skippedSuppressed: result.skippedSuppressed + skippedSuppressed,
    skippedDuplicate: result.skippedDuplicate + personIds.length - new Set(personIds).size };
}

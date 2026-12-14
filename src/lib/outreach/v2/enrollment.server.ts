import "server-only";
/**
 * One person, one V2 campaign type at a time: a person with an open
 * enrollment in a V2 campaign of one type (Corporate, Event, Occasion) is not
 * enrolled in a V2 campaign of another type, so they never receive two
 * differently-framed sequences at once. Legacy campaigns are untouched.
 */
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import { CAMPAIGN_TYPE_LABEL, type CampaignTypeKey } from "./context";

type Executor = Pick<typeof db, "execute">;
export const OPEN_ENROLLMENT_STATUSES = ["pending", "initial_sent", "in_follow_up", "reply_processing"] as const;

export function typeConflictMessage(type: CampaignTypeKey, campaignName: string) {
  return `Already in the ${CAMPAIGN_TYPE_LABEL[type]} campaign "${campaignName}"; finish or stop that sequence first.`;
}

/**
 * For a V2 target campaign: the people (by id and by lower-cased email) who
 * are open in another V2 campaign of a different type, with the reason.
 * Empty for a legacy target.
 */
export async function v2TypeConflicts(executor: Executor, campaignId: string, match: { personIds?: string[]; emails?: string[] }) {
  const byPerson = new Map<string, string>();
  const byEmail = new Map<string, string>();
  const personIds = match.personIds ?? [];
  const emails = (match.emails ?? []).map((email) => email.trim().toLowerCase()).filter(Boolean);
  if (!personIds.length && !emails.length) return { byPerson, byEmail };
  const organizationId = currentOrganizationId();
  const result = await executor.execute<{ person_id: string; email: string | null; type: CampaignTypeKey; name: string }>(sql`
    with target as (
      select intelligence->'context'->>'campaignType' as type from outreach_campaigns
      where id = ${campaignId}::uuid and organization_id = ${organizationId}::uuid and intelligence->'context'->>'architecture' = 'v2'
    )
    select l.person_id, lower(p.email) as email, c.intelligence->'context'->>'campaignType' as type, c.name
    from target t
    join outreach_campaigns c on c.organization_id = ${organizationId}::uuid and c.id <> ${campaignId}::uuid
      and c.intelligence->'context'->>'architecture' = 'v2' and c.intelligence->'context'->>'campaignType' <> t.type
    join outreach_leads l on l.campaign_id = c.id and l.sequence_status in (${sql.join(OPEN_ENROLLMENT_STATUSES.map((status) => sql`${status}`), sql`, `)})
    join people p on p.id = l.person_id and p.organization_id = ${organizationId}::uuid
    where (${personIds.length ? sql`l.person_id in (${sql.join(personIds.map((id) => sql`${id}::uuid`), sql`, `)})` : sql`false`})
       or (${emails.length ? sql`lower(p.email) in (${sql.join(emails.map((email) => sql`${email}`), sql`, `)})` : sql`false`})`);
  const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as { person_id: string; email: string | null; type: CampaignTypeKey; name: string }[];
  for (const row of rows) {
    const reason = typeConflictMessage(row.type, row.name);
    byPerson.set(row.person_id, reason);
    if (row.email) byEmail.set(row.email, reason);
  }
  return { byPerson, byEmail };
}

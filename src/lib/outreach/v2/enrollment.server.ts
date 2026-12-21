import "server-only";
/**
 * Who may join a V2 campaign, given the sequences they are already in:
 *
 * - One V2 campaign type at a time, always: a person open in a V2 campaign of
 *   one type (Corporate, Event, Occasion) is not enrolled in one of another
 *   type, so they never receive two differently-framed sequences at once.
 * - One cold email sequence at a time: a person open in any other started
 *   (active or paused) email campaign is not enrolled in a V2 campaign, unless
 *   that V2 campaign allows overlap (`context.allowOverlap`).
 *
 * Legacy target campaigns are untouched. Both enrollment paths take
 * `lockEnrollmentIdentities` inside their transaction before checking, so two
 * enrollments of the same person cannot both pass.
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

export function overlapConflictMessage(campaignName: string) {
  return `Already in the email campaign "${campaignName}"; finish or stop that sequence first, or allow overlap on this campaign.`;
}

/**
 * Serialises enrollment per person within the organization: a transaction
 * lock on each lower-cased email, taken in sorted order (no deadlocks) and
 * released at commit. Call it before `enrollmentConflicts` in the same
 * transaction.
 */
export async function lockEnrollmentIdentities(tx: Executor, emails: readonly string[]) {
  const organizationId = currentOrganizationId();
  const keys = [...new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean))].sort();
  for (const email of keys) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${organizationId}:email-enrollment:${email}`}, 0))`);
  }
}

/**
 * For a V2 target campaign: the people (by id and by lower-cased email) who
 * cannot join it because of a sequence they are already in, with the reason.
 * Empty for a legacy target.
 */
export async function enrollmentConflicts(executor: Executor, campaignId: string, match: { personIds?: string[]; emails?: string[] }) {
  const byPerson = new Map<string, string>();
  const byEmail = new Map<string, string>();
  const personIds = match.personIds ?? [];
  const emails = (match.emails ?? []).map((email) => email.trim().toLowerCase()).filter(Boolean);
  if (!personIds.length && !emails.length) return { byPerson, byEmail };
  const organizationId = currentOrganizationId();
  type Row = { person_id: string; email: string | null; v2: boolean; type: CampaignTypeKey | null; target_type: CampaignTypeKey; name: string };
  const result = await executor.execute<Row>(sql`
    with target as (
      select intelligence->'context'->>'campaignType' as type,
        coalesce((intelligence->'context'->>'allowOverlap')::boolean, false) as allow_overlap
      from outreach_campaigns
      where id = ${campaignId}::uuid and organization_id = ${organizationId}::uuid and intelligence->'context'->>'architecture' = 'v2'
    )
    select l.person_id, lower(p.email) as email, (c.intelligence->'context'->>'architecture' = 'v2') is true as v2,
      c.intelligence->'context'->>'campaignType' as type, t.type as target_type, c.name
    from target t
    join outreach_campaigns c on c.organization_id = ${organizationId}::uuid and c.id <> ${campaignId}::uuid
    join outreach_leads l on l.campaign_id = c.id and l.sequence_status in (${sql.join(OPEN_ENROLLMENT_STATUSES.map((status) => sql`${status}`), sql`, `)})
    join people p on p.id = l.person_id and p.organization_id = ${organizationId}::uuid
    where ((c.intelligence->'context'->>'architecture' = 'v2' and c.intelligence->'context'->>'campaignType' <> t.type)
        or (not t.allow_overlap and c.status in ('active', 'paused')))
      and ((${personIds.length ? sql`l.person_id in (${sql.join(personIds.map((id) => sql`${id}::uuid`), sql`, `)})` : sql`false`})
        or (${emails.length ? sql`lower(p.email) in (${sql.join(emails.map((email) => sql`${email}`), sql`, `)})` : sql`false`}))`);
  const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Row[];
  // A different-type V2 conflict is the more specific reason; it wins over a plain overlap.
  const typed = (row: Row) => row.v2 && row.type !== null && row.type !== row.target_type;
  for (const row of [...rows].sort((a, b) => Number(typed(a)) - Number(typed(b)))) {
    const reason = typed(row) ? typeConflictMessage(row.type!, row.name) : overlapConflictMessage(row.name);
    byPerson.set(row.person_id, reason);
    if (row.email) byEmail.set(row.email, reason);
  }
  return { byPerson, byEmail };
}

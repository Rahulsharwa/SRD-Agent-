import { enrollmentHasPendingMeeting } from "@/lib/scheduling/outreach";
/**
 * Daily queue build — Phase 1 of AgentSDR-app's two-phase send model, ported
 * from make-mailbox-queue-for-team.ts line-for-line (minus the team/domain
 * layer v2 doesn't have, and Redis lists swapped for the outreach_mailbox_queue
 * table). Runs once a day per organization, at the start of that
 * organization's day (the daily rollover, src/lib/scheduler/dailyRollover.ts;
 * /api/outreach/build-queue triggers it by hand or from an external cron),
 * before the frequent send tick starts draining it.
 *
 * Campaign priority first (src/lib/campaigns/priority.ts), then two passes
 * within each priority, Urgent to Low (planMailboxQueues):
 *   Pass A — leads already mid-sequence and due today get queued first,
 *     ordered by nextSendAt ASC then currentStep DESC: the most-overdue lead
 *     wins, and among equally-due leads the one furthest into its sequence
 *     (e.g. on its 4th follow-up) is queued ahead of one just starting out.
 *     Matches AgentSDR-app's `ORDER BY lead.nextFollowup, lead.followups DESC`.
 *   Pass B — brand-new (`pending`) leads round-robin fill whatever capacity
 *     is left over, same as AgentSDR-app's PENDING-lead fill pass. A campaign
 *     that names its mailboxes (`mailbox_ids`) only fills those.
 * A lower priority only gets what a higher one left, so a Low campaign's
 * follow-up can wait a day behind an Urgent campaign's new leads. With every
 * campaign on Medium (the default) this is the old two-pass fill.
 *
 * Also rebuilt during the day when an Urgent or High campaign gets leads or
 * starts (queueRefresh.ts); a rebuild re-plans the rest of the day without
 * granting a second daily allowance.
 */
import { and, asc, desc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { initialEmails } from "@/lib/initial-outreach/schema";
import { people } from "@/lib/leads/schema";
import { initialCampaignClaimStatuses } from "./initialCampaignClaim";
import { mailboxes, outreachCampaigns, outreachLeads, outreachMailboxQueue } from "./schema";
import { isSameLocalDay } from "./workingHours";
import { isMigrationControlPaused } from "@/lib/migration/controls";
import { inOrg, runInOrganization } from "@/lib/tenancy/scope";
import { leadsInOrg, orgMailboxIds } from "./orgScope";
import { planMailboxQueues, spareCapacityFor } from "./campaignMailboxes";
import { isV2Campaign } from "./v2/version";

type MailboxCapacity = {
  mailboxId: string;
  queue: string[]; // lead ids, in order
  currentAvailableCapacity: number;
};

export type BuildQueueResult = {
  mailboxesConsidered: number;
  followUpsQueued: number;
  newLeadsQueued: number;
};

/**
 * Builds the queues of every organization that has a mailbox, or only of
 * `organizationIds` when given (the daily rollover passes one).
 */
export async function buildMailboxQueues(options: { organizationIds?: string[] } = {}): Promise<BuildQueueResult> {
  if (isMigrationControlPaused("emailOutbound")) {
    console.warn("[outreach/buildQueue] Email outbound is paused; queue rebuild skipped");
    return { mailboxesConsidered: 0, followUpsQueued: 0, newLeadsQueued: 0 };
  }

  // One run, one scope per organization: every organization's queue is
  // built from its own mailboxes, campaigns and leads and nothing else.
  const total: BuildQueueResult = { mailboxesConsidered: 0, followUpsQueued: 0, newLeadsQueued: 0 };
  const withMailboxes = await db.selectDistinct({ organizationId: mailboxes.organizationId }).from(mailboxes);
  const wanted = options.organizationIds ? new Set(options.organizationIds) : null;
  const organizations = wanted ? withMailboxes.filter((o) => wanted.has(o.organizationId)) : withMailboxes;
  for (const { organizationId } of organizations) {
    try {
      const part = await runInOrganization(organizationId, buildOrganizationQueues);
      total.mailboxesConsidered += part.mailboxesConsidered;
      total.followUpsQueued += part.followUpsQueued;
      total.newLeadsQueued += part.newLeadsQueued;
    } catch (err) {
      console.error(`[outreach/buildQueue] organization ${organizationId} failed:`, err);
    }
  }
  return total;
}

async function buildOrganizationQueues(): Promise<BuildQueueResult> {
  const now = new Date();

  // Wipe yesterday's leftover queue — safe to do unconditionally, a rebuild
  // always supersedes whatever was queued before.
  await db.delete(outreachMailboxQueue).where(inArray(outreachMailboxQueue.mailboxId, orgMailboxIds()));
  const connectedMailboxes = await db
    .select()
    .from(mailboxes)
    .where(and(inOrg(mailboxes), eq(mailboxes.status, "connected")))
    // A fixed order, so the round robin starts from the same mailbox every build.
    .orderBy(asc(mailboxes.createdAt), asc(mailboxes.emailAddress));

  // Reset each mailbox's daily counter only if it hasn't already been reset
  // today (in that mailbox's own working-hours timezone) — build-queue must
  // stay safe to re-run more than once in a day (duplicate cron fire, or a
  // manual re-run to pick up a newly-launched campaign) without granting a
  // second full daily allowance by re-zeroing todayEmailsSent.
  const mailboxesNeedingReset = connectedMailboxes.filter(
    (m) => !isSameLocalDay(m.sendCounterResetAt, now, m.workingHours.timezone),
  );
  if (mailboxesNeedingReset.length > 0) {
    await db
      .update(mailboxes)
      .set({ todayEmailsSent: 0, sendCounterResetAt: now })
      .where(and(inOrg(mailboxes), inArray(mailboxes.id, mailboxesNeedingReset.map((m) => m.id))));
  }
  const resetIds = new Set(mailboxesNeedingReset.map((m) => m.id));

  const activeCampaigns = await db.select().from(outreachCampaigns).where(and(inOrg(outreachCampaigns), eq(outreachCampaigns.status, "active")));
  if (activeCampaigns.length === 0 || connectedMailboxes.length === 0) {
    return { mailboxesConsidered: connectedMailboxes.length, followUpsQueued: 0, newLeadsQueued: 0 };
  }
  const activeCampaignIds = activeCampaigns.map((c) => c.id);

  const queues = new Map<string, MailboxCapacity>();
  for (const mailbox of connectedMailboxes) {
    const todaySent = resetIds.has(mailbox.id) ? 0 : mailbox.todayEmailsSent;
    queues.set(mailbox.id, {
      mailboxId: mailbox.id,
      queue: [],
      currentAvailableCapacity: Math.max(0, mailbox.dailySendLimit - todaySent),
    });
  }
  const mailboxIds = connectedMailboxes.map((m) => m.id);
  // A lead whose last send is still unsettled (sendReconcile.ts looks for it
  // in Sent) would only hit its claim and waste the slot.
  const noUnsettledSend = sql`not exists (select 1 from outreach_emails e where e.lead_id = ${outreachLeads.id} and e.status in ('scheduled','uncertain','manual_review'))`;

  // Coarse readiness for capacity planning. The send worker checks the full
  // fingerprint and all recipient policies again before claiming a send.
  const intelligenceQueueReady = sql`exists (
    select 1 from outreach_campaigns ai where ai.id = ${outreachLeads.campaignId} and (
      ai.intelligence is null or (
        ai.intelligence->>'approvedAt' is not null and ${outreachLeads.emailitConsent}->>'evidence' is not null and (
          ai.intelligence->>'mode' = 'automatic' or exists (
            select 1 from outreach_email_drafts d
            where d.lead_id = ${outreachLeads.id} and d.organization_id = ai.organization_id and d.step = ${outreachLeads.currentStep} + 1
              and d.status = 'approved' and d.strategy_revision = (case when ${outreachLeads.campaignRevision} is not null and ${outreachLeads.currentStep} > 0
                then ${outreachLeads.campaignRevision} else (ai.intelligence->>'revision')::int end)
          ) or (
            -- A V2 email is written when it is due, in manual mode too: a lead whose next step has no
            -- draft yet is queued so the send worker writes it; it then waits for a person (not requeued).
            ai.intelligence->'context'->>'architecture' = 'v2' and not exists (
              select 1 from outreach_email_drafts d
              where d.lead_id = ${outreachLeads.id} and d.organization_id = ai.organization_id and d.step = ${outreachLeads.currentStep} + 1
                and d.status in ('generating', 'ready', 'needs_review', 'approved')
            )
          )
        )
      )
    )
  )`;

  // V2 stages are due at a planned local time (09:00 in the campaign's zone), which the once-a-day
  // build usually precedes: a V2 lead due within the coming day is queued, and the send worker puts
  // it back until its time (scheduler.ts). Exactly one stage per lead is ever queued.
  const v2CampaignIds = activeCampaigns.filter(isV2Campaign).map((campaign) => campaign.id);
  const lookahead = new Date(now.getTime() + 24 * 3_600_000);
  const dueBy = v2CampaignIds.length
    ? or(lte(outreachLeads.nextSendAt, now), and(inArray(outreachLeads.campaignId, v2CampaignIds), lte(outreachLeads.nextSendAt, lookahead)))
    : lte(outreachLeads.nextSendAt, now);

  // Leads mid-sequence, due now, pinned to a connected mailbox: most-overdue
  // and deepest-into-sequence first within each priority.
  const dueFollowUps = await db
    .select({ id: outreachLeads.id, campaignId: outreachLeads.campaignId, mailboxId: outreachLeads.mailboxId })
    .from(outreachLeads)
    .where(
      and(
        leadsInOrg(),
        inArray(outreachLeads.mailboxId, mailboxIds),
        inArray(outreachLeads.campaignId, activeCampaignIds),
        or(eq(outreachLeads.sequenceStatus, "initial_sent"), eq(outreachLeads.sequenceStatus, "in_follow_up")),
        dueBy,
        noUnsettledSend,
        intelligenceQueueReady,
        sql`not ${enrollmentHasPendingMeeting(outreachLeads.id)}`,
      ),
    )
    .orderBy(asc(outreachLeads.nextSendAt), desc(outreachLeads.currentStep));

  // Brand-new leads, loaded per campaign up to the capacity of the mailboxes
  // it may use (before any follow-up takes a slot: an upper bound, since
  // priority decides below who actually gets the room).
  const slots = Array.from(queues.values());
  const gmailIds = connectedMailboxes.filter((mailbox) => mailbox.provider === "gmail").map((mailbox) => mailbox.id);
  const campaignMailboxIds = (campaign: typeof outreachCampaigns.$inferSelect) => campaign.emailitMailboxId
    ? [campaign.emailitMailboxId] : campaign.mailboxIds?.filter((id) => gmailIds.includes(id)) ?? gmailIds;
  const newLeads: Array<{ id: string; campaignId: string; mailboxId: string | null; pinStrict: boolean; createdAt: Date | null }> = [];
  for (const campaign of activeCampaigns) {
    const room = spareCapacityFor(campaignMailboxIds(campaign), slots);
    if (room === 0) continue;
    // A pending lead with a mailbox already set is pinned to it (a referral);
    // assignNewLeads keeps it there. A campaign whose emails a person approves
    // sends its first emails in the order they were approved; others in the order leads joined.
    const order = campaign.intelligence?.mode === "manual"
      ? sql<Date>`coalesce((select max(d.approved_at) from outreach_email_drafts d where d.lead_id = ${outreachLeads.id}
          and d.step = 1 and d.status = 'approved'), ${outreachLeads.createdAt})`.mapWith(outreachLeads.createdAt)
      : outreachLeads.createdAt;
    const pending = await db
      .select({ id: outreachLeads.id, campaignId: outreachLeads.campaignId, mailboxId: outreachLeads.mailboxId, pinStrict: sql<boolean>`${outreachLeads.replyThread} is not null`, createdAt: order })
      .from(outreachLeads)
      .where(
        and(
          leadsInOrg(),
          eq(outreachLeads.campaignId, campaign.id),
          eq(outreachLeads.sequenceStatus, "pending"),
          noUnsettledSend,
          intelligenceQueueReady,
          sql`not ${enrollmentHasPendingMeeting(outreachLeads.id)}`,
          sql`not exists (${db.select({ id: initialEmails.id }).from(initialEmails)
            .innerJoin(people, eq(initialEmails.recipient, sql`lower(trim(${people.email}))`))
            .where(and(inOrg(initialEmails), inOrg(people), eq(initialEmails.campaignId, outreachLeads.campaignId),
              eq(people.id, outreachLeads.personId), inArray(initialEmails.status, initialCampaignClaimStatuses)))})`,
          campaign.emailitMailboxId ? sql`${outreachLeads.emailitConsent} is not null` : undefined,
          // A V2 first touch parked by the send worker waits for its planned day.
          isV2Campaign(campaign) ? or(isNull(outreachLeads.nextSendAt), lte(outreachLeads.nextSendAt, lookahead)) : undefined,
        ),
      )
      .orderBy(asc(order), asc(outreachLeads.id))
      .limit(room);
    newLeads.push(...pending);
  }

  const { followUpsQueued, newLeadsQueued } = planMailboxQueues({
    slots,
    followUps: dueFollowUps.flatMap((lead) => (lead.mailboxId ? [{ ...lead, mailboxId: lead.mailboxId }] : [])),
    newLeads,
    campaigns: activeCampaigns.map((campaign) => ({ id: campaign.id, priority: campaign.priority, mailboxIds: campaignMailboxIds(campaign) })),
  });

  const rows: Array<{ mailboxId: string; leadId: string; position: number }> = [];
  for (const cap of queues.values()) {
    cap.queue.forEach((leadId, index) => rows.push({ mailboxId: cap.mailboxId, leadId, position: index }));
  }
  if (rows.length > 0) {
    await db.insert(outreachMailboxQueue).values(rows)
      .onConflictDoNothing({ target: outreachMailboxQueue.leadId });
  }

  return { mailboxesConsidered: connectedMailboxes.length, followUpsQueued, newLeadsQueued };
}

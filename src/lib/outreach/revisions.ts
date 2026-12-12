import { sql, type SQL } from "drizzle-orm";
import type { OutreachLeadStatus } from "./schema";

/**
 * Campaign revisions (docs/baserow-cloud/plan.md §3.4), the pure half.
 *
 * An AI campaign's strategy is edited while paused and approved as a new
 * revision (outreach_campaign_revisions). Each enrollment runs on one:
 * `outreach_leads.campaign_revision`. On approval every enrollment moves or
 * stays by its state (`revisionDecision`); between approvals the rule that
 * reads it is `effectiveRevision`:
 *
 *  - a lead that has not sent its first email follows the campaign's current
 *    strategy (it moves on the next approval anyway, and previews of a saved,
 *    not yet approved strategy must show the new version);
 *  - a lead that has sent keeps the revision it started on, so a mid-sequence
 *    change to the brief never rewrites the story it is in the middle of.
 *
 * A revision never overrides suppression, consent or an unsettled send.
 */

export type RevisionDecision = "move" | "keep" | "stopped" | "suppressed";

export type EnrollmentRevisionState = {
  sequenceStatus: OutreachLeadStatus;
  currentStep: number;
  /** A claimed send (outreach_emails `scheduled`) not yet settled: the provider may have it. */
  unsettledSend: boolean;
};

const RUNNING: readonly OutreachLeadStatus[] = ["pending", "initial_sent", "in_follow_up"];
const SUPPRESSED: readonly OutreachLeadStatus[] = ["suppressed", "bounced"];

/** What a newly approved revision does to one enrollment (plan §3.4 table). */
export function revisionDecision(state: EnrollmentRevisionState): RevisionDecision {
  if (SUPPRESSED.includes(state.sequenceStatus)) return "suppressed";
  if (!RUNNING.includes(state.sequenceStatus)) return "stopped";
  // Sending (or possibly sent, awaiting reconcile): keeps its revision. There is
  // no safe way to cancel a claim before Phase 6's send attempts exist.
  if (state.unsettledSend) return "keep";
  // Mid-sequence: keeps its revision by default.
  if (state.currentStep > 0) return "keep";
  return "move";
}

/** The revision a lead's next draft is written from. */
export function effectiveRevision(lead: { campaignRevision: number | null; currentStep: number }, current: number): number {
  return lead.campaignRevision !== null && lead.currentStep > 0 ? lead.campaignRevision : current;
}

/** `effectiveRevision` in SQL, for a lead alias and its campaign alias (raw SQL fragments). */
export function effectiveRevisionSql(lead: string, campaign: string): SQL<number> {
  const l = sql.raw(lead);
  const c = sql.raw(campaign);
  return sql<number>`(case when ${l}.campaign_revision is not null and ${l}.current_step > 0
    then ${l}.campaign_revision else (${c}.intelligence->>'revision')::int end)`;
}

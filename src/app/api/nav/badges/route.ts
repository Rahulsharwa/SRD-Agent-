import { sql } from "drizzle-orm";
import { authContextErrorResponse, withOrgContext } from "@/lib/auth/context";
import { db } from "@/lib/db";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import type { NavBadges } from "@/components/nav/navConfig";

export const dynamic = "force-dynamic";

/**
 * GET /api/nav/badges — the sidebar's live counts, in one statement so the
 * sidebar's poll costs a single pooled connection for a moment.
 */
export async function GET(request: Request) {
  try {
    return await withOrgContext(request, async () => {
    const org = currentOrganizationId();
    const [row] = await db.execute<Record<string, number>>(sql`
      SELECT
        (SELECT count(*) FROM crm_records WHERE organization_id = ${org} AND workflow_state = 'action_required')::int AS action_required,
        (SELECT count(*) FROM crm_drafts d WHERE d.status = 'awaiting_review'
          AND d.crm_record_id IN (SELECT id FROM crm_records WHERE organization_id = ${org}))::int AS drafts,
        (SELECT count(*) FROM outreach_mailboxes WHERE organization_id = ${org} AND status = 'failed')::int AS accounts`);
    const n = (v: unknown) => Number(v ?? 0) || 0;
    const body: NavBadges = {
      actionRequired: n(row?.action_required),
      draftsAwaitingReview: n(row?.drafts),
      accountsNeedingAttention: n(row?.accounts),
    };
    return Response.json(body, { headers: { "Cache-Control": "no-store" } });
    });
  } catch (error) {
    const denied = authContextErrorResponse(error);
    if (denied) return denied;
    console.error("[nav:badges]", error);
    return Response.json({ error: "Could not load counts" }, { status: 500 });
  }
}

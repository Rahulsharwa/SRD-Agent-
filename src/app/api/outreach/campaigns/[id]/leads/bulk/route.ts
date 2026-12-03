import { z } from "zod";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { ImportedLeadError } from "@/lib/imported-leads/errors";
import { IntelligenceError } from "@/lib/outreach/intelligence/errors";
import { draftListQuery, MAX_BULK, resolveSelection, reviewDrafts, stopSelected } from "@/lib/outreach/intelligence/drafts";
import { syncCampaignLeadToBaserow } from "@/lib/outreach/intelligence/crmSync";
import { getCampaign } from "@/lib/outreach/campaigns";
import { requestSameDayQueueRefresh } from "@/lib/outreach/queueRefresh";

type Params = { params: Promise<{ id: string }> };
const ids = z.array(z.uuid()).max(MAX_BULK);
const selection = z.union([z.object({ ids }), z.object({ all: z.literal(true), except: ids, filter: draftListQuery })]);
const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approveDrafts"), step: z.number().int().min(1).max(8), selection }),
  z.object({ action: z.literal("rejectDrafts"), step: z.number().int().min(1).max(8), selection }),
  z.object({ action: z.literal("stop"), selection }),
  z.object({ action: z.literal("syncBaserow"), selection }),
]);
const SYNC_LIMIT = 200;

/**
 * POST /api/outreach/campaigns/[id]/leads/bulk: one action over a selection of
 * the campaign's leads, either explicit ids or every lead matching the drafts
 * list filter minus exceptions (ADR-005). Answers what was applied and what was
 * skipped, by reason.
 */
export async function POST(request: Request, { params }: Params) {
  try {
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      const id = z.uuid().parse((await params).id);
      const campaign = await getCampaign(id);
      if (!campaign) throw new IntelligenceError("Campaign unavailable.", 404);
      const body = input.parse(await request.json());
      const leadIds = await resolveSelection(id, body.selection);
      if (body.action === "approveDrafts" || body.action === "rejectDrafts") {
        const result = await reviewDrafts(id, leadIds, body.step, body.action === "approveDrafts" ? "approve" : "reject", org.userId);
        if (campaign.status === "active" && result.applied) await requestSameDayQueueRefresh([id]);
        return Response.json(result);
      }
      if (body.action === "stop") return Response.json(await stopSelected(id, leadIds));
      if (leadIds.length > SYNC_LIMIT) throw new IntelligenceError(`Sync at most ${SYNC_LIMIT} leads at a time.`);
      let applied = 0;
      let unlinked = 0;
      let failed = 0;
      for (const leadId of leadIds) {
        try {
          const result = await syncCampaignLeadToBaserow(id, leadId);
          if (result.synced) applied += 1; else unlinked += 1;
        } catch (error) {
          if (!(error instanceof IntelligenceError) && !(error instanceof ImportedLeadError)) throw error;
          failed += 1;
        }
      }
      return Response.json({ requested: leadIds.length, applied, skipped: [
        { reason: "No linked Baserow row", count: unlinked }, { reason: "Baserow refused the update", count: failed },
      ].filter((item) => item.count) });
    });
  } catch (error) {
    const known = error instanceof IntelligenceError;
    return authContextErrorResponse(error) ?? Response.json({
      error: known ? error.message : error instanceof z.ZodError ? "Check the selection and action." : "Could not apply this action.",
    }, { status: known ? error.status : error instanceof z.ZodError ? 400 : 500 });
  }
}

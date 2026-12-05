import { z } from "zod";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { ImportedLeadError } from "@/lib/imported-leads/errors";
import { campaignResearchSubject, campaignResearchView } from "@/lib/research/campaign";
import { researchPerson } from "@/lib/research/run";
import { approvePersonResearch, rejectPersonResearch, ResearchError } from "@/lib/research/store";
import { withApiUsage } from "@/lib/api-usage/track";

type Params = { params: Promise<{ id: string; leadId: string }> };
const scope = z.object({ id: z.uuid(), leadId: z.uuid() });
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("run") }),
  z.object({ action: z.literal("approve"), digest }),
  z.object({ action: z.literal("reject"), digest, reason: z.string().trim().min(1).max(300) }),
]);

function failure(error: unknown) {
  const expected = error instanceof ResearchError || error instanceof ImportedLeadError;
  return authContextErrorResponse(error) ?? Response.json({
    error: expected ? error.message : error instanceof z.ZodError ? "Check the campaign lead and research action." : "Research could not be completed.",
  }, { status: expected ? error.status : error instanceof z.ZodError ? 400 : 500 });
}

export async function GET(request: Request, { params }: Params) {
  try {
    return await withOrgContext(request, async () => {
      const { id, leadId } = scope.parse(await params);
      return Response.json(await campaignResearchView(id, leadId));
    });
  } catch (error) { return failure(error); }
}

export async function POST(request: Request, { params }: Params) {
  try {
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      const { id, leadId } = scope.parse(await params);
      const input = action.parse(await request.json().catch(() => null));
      const subject = await campaignResearchSubject(id, leadId);
      if (input.action === "run") {
        await withApiUsage({ campaignId: id }, () => researchPerson(subject.personId, org.organizationName, request.signal));
      } else {
        if (subject.imported) throw new ResearchError("Review this lead’s research in Imported Leads.", 409);
        if (input.action === "approve") await approvePersonResearch(subject.personId, input.digest, org.userId);
        else await rejectPersonResearch(subject.personId, org.userId, input.reason, input.digest);
      }
      return Response.json(await campaignResearchView(id, leadId));
    });
  } catch (error) { return failure(error); }
}

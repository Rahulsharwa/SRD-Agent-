import { z } from "zod";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { IntelligenceError } from "@/lib/outreach/intelligence/errors";
import { updateCampaignContext } from "@/lib/outreach/intelligence/strategy";
import { campaignContext } from "@/lib/outreach/v2/context";

type Params = { params: Promise<{ id: string }> };
const body = z.strictObject({ revision: z.number().int().min(0), context: campaignContext });

// PATCH /api/outreach/campaigns/:id/context — { revision, context }: a V2 campaign's context, as a new strategy revision.
export async function PATCH(request: Request, { params }: Params) {
  try {
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      const id = z.uuid().parse((await params).id);
      let json: unknown;
      try { json = await request.json(); } catch { return Response.json({ error: "invalid JSON body" }, { status: 400 }); }
      const parsed = body.safeParse(json);
      if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? "Check the campaign context." }, { status: 400 });
      return Response.json(await updateCampaignContext(id, parsed.data.revision, parsed.data.context));
    });
  } catch (error) {
    const auth = authContextErrorResponse(error);
    if (auth) return auth;
    if (error instanceof IntelligenceError) return Response.json({ error: error.message }, { status: error.status });
    if (error instanceof z.ZodError) return Response.json({ error: "Choose a valid campaign." }, { status: 400 });
    throw error;
  }
}

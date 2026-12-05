import { z } from "zod";
import { requirePermission, withOrgContext } from "@/lib/auth/context";
import { assertSameOriginMutation, CrmRequestError } from "@/lib/crm/http";
import { discoveryFailure } from "@/lib/discovery/http";
import { searchNovelty } from "@/lib/discovery/memory";
import { applyRecommendations, generateRecommendations, recommendationHistory } from "@/lib/discovery/strategist";
import { getDiscoveryCampaign } from "@/lib/discovery/store";

type Params = { params: Promise<{ id: string }> };
const revision = z.number().int().positive().max(2147483647);
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("suggest"), revision, requestId: z.uuid(),
    candidateNames: z.array(z.string().trim().min(1).max(740)).max(50) }),
  z.strictObject({ action: z.literal("apply"), revision, requestId: z.uuid(), indexes: z.array(z.number().int().min(0).max(9)).min(1).max(10) }),
]);

export async function GET(request: Request, { params }: Params) {
  try {
    return await withOrgContext(request, async () => {
      const id = z.uuid().parse((await params).id);
      const { config, campaign } = await getDiscoveryCampaign(id);
      const keywords = config.method === "keyword" ? await Promise.all(config.keywords.map((keyword) => searchNovelty(keyword))) : [];
      return Response.json({ sets: await recommendationHistory(id, campaign.revision), keywords });
    });
  } catch (error) { return discoveryFailure(error); }
}
export async function POST(request: Request, { params }: Params) {
  try {
    assertSameOriginMutation(request);
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      const campaignId = z.uuid().parse((await params).id);
      const input = command.parse(await request.json().catch(() => null));
      if (input.action === "apply") return Response.json(await applyRecommendations(campaignId, input.revision, input.requestId, input.indexes, org.userId));
      return Response.json(await generateRecommendations({ ...input, campaignId, userId: org.userId }));
    });
  } catch (error) {
    if (error instanceof CrmRequestError) return Response.json({ error: "Cross-origin discovery request rejected." }, { status: 403 });
    return discoveryFailure(error);
  }
}

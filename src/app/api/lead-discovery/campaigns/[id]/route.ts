import { z } from "zod";
import { requirePermission, withOrgContext } from "@/lib/auth/context";
import { configuration } from "@/lib/discovery/config";
import { discoveryFailure } from "@/lib/discovery/http";
import { getDiscoveryCampaign, reviewDiscoveryConfiguration, saveDiscoveryConfiguration } from "@/lib/discovery/store";

type Params = { params: Promise<{ id: string }> };
const revision = z.number().int().positive().max(2147483647);
const mutation = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("save"), revision, config: configuration }),
  z.strictObject({ action: z.enum(["review", "approve"]), revision }),
]);

export async function GET(request: Request, { params }: Params) {
  try {
    return await withOrgContext(request, async () => Response.json(await getDiscoveryCampaign(z.uuid().parse((await params).id))));
  } catch (error) { return discoveryFailure(error); }
}

export async function PATCH(request: Request, { params }: Params) {
  try {
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      const id = z.uuid().parse((await params).id);
      const input = mutation.parse(await request.json().catch(() => null));
      const campaign = input.action === "save"
        ? await saveDiscoveryConfiguration(id, input.revision, input.config, org.userId)
        : await reviewDiscoveryConfiguration(id, input.revision, input.action, org.userId);
      return Response.json(campaign);
    });
  } catch (error) { return discoveryFailure(error); }
}

import { z } from "zod";
import { requirePermission, withOrgContext } from "@/lib/auth/context";
import { configuration } from "@/lib/discovery/config";
import { discoveryFailure } from "@/lib/discovery/http";
import { createDiscoveryCampaign, listDiscoveryCampaigns } from "@/lib/discovery/store";

export async function GET(request: Request) {
  try {
    return await withOrgContext(request, async () => {
      const page = z.coerce.number().int().min(1).max(10000).parse(new URL(request.url).searchParams.get("page") ?? "1");
      return Response.json(await listDiscoveryCampaigns(page));
    });
  } catch (error) { return discoveryFailure(error); }
}

export async function POST(request: Request) {
  try {
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      const config = configuration.parse(await request.json().catch(() => null));
      return Response.json(await createDiscoveryCampaign(config, org.userId), { status: 201 });
    });
  } catch (error) { return discoveryFailure(error); }
}

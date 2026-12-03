import { z } from "zod";
import { requirePermission, withOrgContext } from "@/lib/auth/context";
import { leadErrorResponse } from "@/lib/imported-leads/api";
import { initialSendingSettings, saveInitialSendingMode } from "@/lib/initial-outreach/settings";

export async function GET(request: Request) {
  try {
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      return Response.json(await initialSendingSettings());
    });
  } catch (error) { return leadErrorResponse(error); }
}

export async function PUT(request: Request) {
  try {
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      const input = z.object({ campaignId: z.uuid().nullable(), mode: z.enum(["manual", "automatic", "inherit"]) })
        .safeParse(await request.json().catch(() => null));
      if (!input.success) return Response.json({ error: "Invalid sending preference." }, { status: 400 });
      return Response.json(await saveInitialSendingMode(input.data.campaignId, input.data.mode));
    });
  } catch (error) { return leadErrorResponse(error); }
}

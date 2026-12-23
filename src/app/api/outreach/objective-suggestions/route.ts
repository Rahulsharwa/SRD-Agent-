import { z } from "zod";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { ImportedLeadError } from "@/lib/imported-leads/errors";
import { objectiveSuggestionRequest, suggestObjectives } from "@/lib/outreach/intelligence/objective";

/** POST: three suggested objectives for a campaign being created or edited. Nothing is saved. */
export async function POST(request: Request) {
  try {
    return await withOrgContext(request, async (org) => {
      requirePermission(org, { integrations: ["manage"] });
      const input = objectiveSuggestionRequest.parse(await request.json());
      return Response.json({ objectives: await suggestObjectives(input, org.organizationName, request.signal) });
    });
  } catch (error) {
    if (error instanceof ImportedLeadError) return Response.json({ error: error.message }, { status: error.status });
    return authContextErrorResponse(error) ?? Response.json({
      error: error instanceof z.ZodError ? "Check the campaign type, dates and offering." : "Could not suggest objectives. Try again.",
    }, { status: error instanceof z.ZodError ? 400 : 500 });
  }
}

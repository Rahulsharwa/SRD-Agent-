import { z } from "zod";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { analyzeCompanyWebsite, ProfileModelError } from "@/lib/organization-intelligence/analyze";
import { parseWebsite, WebsiteError } from "@/lib/organization-intelligence/website";

const inputSchema = z.object({ website: z.string().trim().min(1).max(2_000) });

export async function POST(request: Request) {
  try {
    return await withOrgContext(request, async (ctx) => {
      requirePermission(ctx, { aiSettings: ["manage"] });
      const result = inputSchema.safeParse(await request.json().catch(() => null));
      if (!result.success) return Response.json({ error: "Enter the company website." }, { status: 400 });
      const url = parseWebsite(result.data.website);
      return Response.json(await analyzeCompanyWebsite(url.href, request.signal));
    });
  } catch (error) {
    return authContextErrorResponse(error) ?? Response.json(
      { error: error instanceof WebsiteError || error instanceof ProfileModelError ? error.message : "Could not read the company website. Try again." },
      { status: error instanceof WebsiteError ? 422 : error instanceof ProfileModelError ? 503 : 502 },
    );
  }
}

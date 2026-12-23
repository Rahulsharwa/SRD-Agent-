import { NextRequest, NextResponse } from "next/server";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { parseBrandingInput } from "@/lib/branding/branding";
import { BrandingSaveError, saveOrganizationBranding } from "@/lib/branding/branding.server";

// PUT /api/organization/branding: replace the active organization's
// white-label branding (display name, favicon, colours, website, support
// email). Owners and admins (Better Auth's organization:update, the same
// permission as renaming the organization). The organization is the
// session's active one — never taken from the body — and only the `branding`
// key of its metadata changes. Body: every field; an empty or missing one is
// cleared. → 200 { branding } | 400 { error, fields }.
export async function PUT(req: NextRequest) {
  const body: unknown = await req.json().catch(() => undefined);
  try {
    return await withOrgContext(req, async (ctx) => {
      requirePermission(ctx, { organization: ["update"] });
      const parsed = parseBrandingInput(body);
      if (!parsed.ok) {
        const { form, ...fields } = parsed.errors;
        return NextResponse.json({ error: form ?? "Some fields need fixing.", fields }, { status: 400 });
      }
      const branding = await saveOrganizationBranding(ctx.organizationId, parsed.value);
      return NextResponse.json({ branding });
    });
  } catch (error) {
    const denied = authContextErrorResponse(error);
    if (denied) return denied;
    if (error instanceof BrandingSaveError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error("[branding] save failed:", error);
    return NextResponse.json({ error: "Could not save the branding" }, { status: 500 });
  }
}

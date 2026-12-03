import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { approvalSchema } from "@/lib/organization-intelligence/profile";
import {
  approvedOrganizationProfile, approveOrganizationProfile, organizationProfileHistory, ProfileConflict,
} from "@/lib/organization-intelligence/store";

export async function GET(request: Request) {
  try {
    return await withOrgContext(request, async (ctx) => {
      requirePermission(ctx, { aiSettings: ["manage"] });
      const version = new URL(request.url).searchParams.get("version");
      if (version === null) {
        const [current, history] = await Promise.all([approvedOrganizationProfile(), organizationProfileHistory()]);
        return Response.json({ current, history });
      }
      if (!/^[1-9][0-9]{0,9}$/.test(version) || Number(version) > 2_147_483_647) {
        return Response.json({ error: "Invalid profile version." }, { status: 400 });
      }
      const result = await approvedOrganizationProfile(Number(version));
      return result ? Response.json(result) : Response.json({ error: "Profile version not found." }, { status: 404 });
    });
  } catch (error) {
    return authContextErrorResponse(error) ?? Response.json({ error: "Could not load profile." }, { status: 500 });
  }
}

export async function PUT(request: Request) {
  try {
    return await withOrgContext(request, async (ctx) => {
      requirePermission(ctx, { aiSettings: ["manage"] });
      const result = approvalSchema.safeParse(await request.json().catch(() => null));
      if (!result.success) {
        return Response.json({ error: result.error.issues.find((issue) => issue.code === "custom")?.message ?? "Check the profile fields." }, { status: 400 });
      }
      const { baseVersion, profile } = result.data;
      return Response.json(await approveOrganizationProfile(profile, baseVersion, ctx.userId));
    });
  } catch (error) {
    return authContextErrorResponse(error) ?? Response.json(
      { error: error instanceof ProfileConflict ? error.message : "Could not approve profile." },
      { status: error instanceof ProfileConflict ? 409 : 500 },
    );
  }
}

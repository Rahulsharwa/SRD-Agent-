import { NextRequest, NextResponse } from "next/server";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { MODULE_KEYS, type ModuleState } from "@/lib/modules/modules";
import { organizationModuleState, setOrganizationModules } from "@/lib/modules/modules.server";

export const dynamic = "force-dynamic";

function failure(error: unknown, fallback: string): Response {
  const denied = authContextErrorResponse(error);
  if (denied) return denied;
  console.error("[settings:modules]", error);
  return NextResponse.json({ error: fallback }, { status: 500 });
}

// GET /api/settings/modules: { modules: ModuleState }. Any member: the sidebar reads it.
export async function GET(req: NextRequest) {
  try {
    return await withOrgContext(req, async () =>
      NextResponse.json({ modules: await organizationModuleState() }, { headers: { "Cache-Control": "no-store" } }),
    );
  } catch (error) {
    return failure(error, "Could not load the modules");
  }
}

// PUT /api/settings/modules: body { linkedin?: boolean, whatsapp?: boolean }; owners and admins.
export async function PUT(req: NextRequest) {
  const body: unknown = await req.json().catch(() => null);
  const changes: Partial<ModuleState> = {};
  if (body && typeof body === "object") {
    for (const key of MODULE_KEYS) {
      const value = (body as Record<string, unknown>)[key];
      if (typeof value === "boolean") changes[key] = value;
    }
  }
  if (!Object.keys(changes).length) return NextResponse.json({ error: "Nothing to change" }, { status: 400 });
  try {
    return await withOrgContext(req, async (ctx) => {
      requirePermission(ctx, { organization: ["update"] });
      return NextResponse.json({ modules: await setOrganizationModules(changes, ctx.userEmail) });
    });
  } catch (error) {
    return failure(error, "Could not save the modules");
  }
}

import { NextRequest, NextResponse } from "next/server";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";
import { suppress, SuppressionError, unsuppressAddress } from "@/lib/suppression/service";

// POST /api/outreach/suppressions — { email, scope: "address" | "person", note? }: block by hand.
// DELETE /api/outreach/suppressions — { email, note? }: lift an address block (owners and admins).
export async function POST(req: NextRequest) {
  try {
    return await withOrgContext(req, async (ctx) => {
      const body = await req.json().catch(() => null) as { email?: unknown; scope?: unknown; note?: unknown } | null;
      if (typeof body?.email !== "string" || (body.scope !== "address" && body.scope !== "person")) {
        return NextResponse.json({ error: "email and scope (address or person) are required" }, { status: 400 });
      }
      const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 2_000) : "Added by hand";
      const result = await suppress({
        event: body.scope === "person" ? "manual_person" : "manual_address", scope: body.scope, email: body.email,
        note, source: "ui", actor: { type: "authenticated_operator", ref: ctx.userName || ctx.userEmail },
      });
      return NextResponse.json(result);
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    return await withOrgContext(req, async (ctx) => {
      requirePermission(ctx, { integrations: ["manage"] });
      const body = await req.json().catch(() => null) as { email?: unknown; note?: unknown } | null;
      if (typeof body?.email !== "string") return NextResponse.json({ error: "email is required" }, { status: 400 });
      await unsuppressAddress(body.email, ctx.userName || ctx.userEmail, typeof body.note === "string" ? body.note : "");
      return NextResponse.json({ ok: true });
    });
  } catch (error) {
    return errorResponse(error);
  }
}

function errorResponse(error: unknown) {
  if (error instanceof SuppressionError) return NextResponse.json({ error: error.message }, { status: error.status });
  if (error instanceof Error && error.message === "An address block needs a valid email address") {
    return NextResponse.json({ error: "Enter a valid email address." }, { status: 400 });
  }
  const auth = authContextErrorResponse(error);
  if (auth) return auth;
  throw error;
}

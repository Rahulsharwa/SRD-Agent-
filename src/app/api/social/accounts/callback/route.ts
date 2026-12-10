import { NextResponse, type NextRequest } from "next/server";
import { completeConnect, verifyConnectState } from "@/lib/social/accounts.server";
import { socialRoute } from "@/lib/social/http";

// GET /api/social/accounts/callback?state=…&accountId=…&username=… — Zernio's redirect_url.
// Behind the session cookie; the signed state must match the signed-in organization.
export async function GET(request: NextRequest) {
  return socialRoute(request, { manage: true }, async (ctx) => {
    const params = request.nextUrl.searchParams;
    const back = new URL("/settings/social-media", request.nextUrl.origin);
    const platform = verifyConnectState(params.get("state") ?? "", ctx.organizationId);
    if (!platform) {
      back.searchParams.set("connect", "invalid");
      return NextResponse.redirect(back);
    }
    if (params.get("error")) {
      back.searchParams.set("connect", "declined");
      return NextResponse.redirect(back);
    }
    try {
      const account = await completeConnect(platform, params.get("accountId"));
      back.searchParams.set("connect", "ok");
      back.searchParams.set("account", account.id);
    } catch {
      back.searchParams.set("connect", "failed");
    }
    return NextResponse.redirect(back);
  });
}

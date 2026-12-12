import { NextRequest, NextResponse } from "next/server";
import { authContextErrorResponse, withOrgContext } from "@/lib/auth/context";
import { sendsNeedingReview } from "@/lib/outreach/sendReview.server";

// GET /api/outreach/sends?status=manual_review[&campaignId=…] — sends whose delivery a person must decide.
export async function GET(req: NextRequest) {
  try {
    return await withOrgContext(req, async () => {
      const params = req.nextUrl.searchParams;
      if ((params.get("status") ?? "manual_review") !== "manual_review") {
        return NextResponse.json({ error: "Only status=manual_review is listed" }, { status: 400 });
      }
      const campaignId = params.get("campaignId");
      if (campaignId && !/^[0-9a-f-]{36}$/i.test(campaignId)) return NextResponse.json({ error: "Invalid campaignId" }, { status: 400 });
      return NextResponse.json({ sends: await sendsNeedingReview(campaignId ?? undefined) });
    });
  } catch (error) {
    const auth = authContextErrorResponse(error);
    if (auth) return auth;
    throw error;
  }
}

import { NextRequest, NextResponse } from "next/server";
import { authContextErrorResponse, withOrgContext } from "@/lib/auth/context";
import { listDuplicateReviews } from "@/lib/leads/duplicateReviews.server";

// GET /api/leads/duplicate-reviews?status=open|duplicate|not_duplicate
export async function GET(req: NextRequest) {
  try {
    return await withOrgContext(req, async () => {
      const raw = req.nextUrl.searchParams.get("status") ?? "open";
      if (raw !== "open" && raw !== "duplicate" && raw !== "not_duplicate") {
        return NextResponse.json({ error: "status must be open, duplicate or not_duplicate" }, { status: 400 });
      }
      const limit = Number(req.nextUrl.searchParams.get("limit") ?? 50);
      return NextResponse.json({ reviews: await listDuplicateReviews(raw, Number.isFinite(limit) ? limit : 50) });
    });
  } catch (error) {
    const auth = authContextErrorResponse(error);
    if (auth) return auth;
    throw error;
  }
}

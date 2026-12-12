import { NextRequest, NextResponse } from "next/server";
import { authContextErrorResponse, withOrgContext } from "@/lib/auth/context";
import { DuplicateReviewError, resolveDuplicateReview } from "@/lib/leads/duplicateReviews.server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// POST /api/leads/duplicate-reviews/:id — { status: "duplicate" | "not_duplicate" }
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    return await withOrgContext(req, async (ctx) => {
      const { id } = await params;
      if (!UUID.test(id)) return NextResponse.json({ error: "Review not found." }, { status: 404 });
      const body = await req.json().catch(() => null) as { status?: unknown } | null;
      if (body?.status !== "duplicate" && body?.status !== "not_duplicate") {
        return NextResponse.json({ error: "status must be duplicate or not_duplicate" }, { status: 400 });
      }
      const review = await resolveDuplicateReview(id, body.status, ctx.userName || ctx.userEmail);
      return NextResponse.json({ review });
    });
  } catch (error) {
    if (error instanceof DuplicateReviewError) return NextResponse.json({ error: error.message }, { status: error.status });
    const auth = authContextErrorResponse(error);
    if (auth) return auth;
    throw error;
  }
}

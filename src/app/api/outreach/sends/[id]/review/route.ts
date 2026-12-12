import { NextRequest, NextResponse } from "next/server";
import { authContextErrorResponse, withOrgContext } from "@/lib/auth/context";
import { resolveSendReview, SendReviewError } from "@/lib/outreach/sendReview.server";

// POST /api/outreach/sends/:id/review — { outcome: "sent" | "not_sent" }: a person settles a send held for review.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    return await withOrgContext(req, async (ctx) => {
      if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: "Send not found" }, { status: 404 });
      const body = await req.json().catch(() => null) as { outcome?: unknown } | null;
      if (body?.outcome !== "sent" && body?.outcome !== "not_sent") {
        return NextResponse.json({ error: "outcome must be sent or not_sent" }, { status: 400 });
      }
      return NextResponse.json(await resolveSendReview(id, body.outcome, ctx.userName || ctx.userEmail));
    });
  } catch (error) {
    if (error instanceof SendReviewError) return NextResponse.json({ error: error.message }, { status: error.status });
    const auth = authContextErrorResponse(error);
    if (auth) return auth;
    throw error;
  }
}

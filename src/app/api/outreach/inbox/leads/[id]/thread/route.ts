import { NextRequest, NextResponse } from "next/server";
import { getThreadForLead } from "@/lib/inbox/queries";
import { withOrgContext, authContextErrorResponse } from "@/lib/auth/context";

// GET /api/outreach/inbox/leads/[id]/thread
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    return await withOrgContext(_req, async () => {
      const { id } = await params;
      const query = _req.nextUrl.searchParams.get("emailitThread");
      if (query && query !== "unassigned" && query !== "gmail" && !/^[a-f0-9-]{36}$/.test(query)) return NextResponse.json({ error: "Invalid conversation" }, { status: 400 });
      const result = await getThreadForLead(id, query ?? undefined);
      if (!result) return NextResponse.json({ error: "not found" }, { status: 404 });
      return NextResponse.json(result);
    });
  } catch (error) {
    const response = authContextErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

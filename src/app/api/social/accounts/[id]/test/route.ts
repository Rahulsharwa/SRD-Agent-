import type { NextRequest } from "next/server";
import { testAccount } from "@/lib/social/accounts.server";
import { socialRoute } from "@/lib/social/http";

type Ctx = { params: Promise<{ id: string }> };

// POST /api/social/accounts/:id/test — authorization status only (GET /v1/accounts/health). Never posts.
export async function POST(request: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return socialRoute(request, {}, async () => testAccount(id));
}

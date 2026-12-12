import type { NextRequest } from "next/server";
import { baserowRoute } from "@/lib/baserow/http";
import { checkBaserowConnection } from "@/lib/baserow/connections.server";

// POST /api/baserow/connections/:id/check — read-only (token check or sign-in, table list); records health.
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return baserowRoute(request, async () => checkBaserowConnection((await params).id));
}

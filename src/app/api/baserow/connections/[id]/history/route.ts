import type { NextRequest } from "next/server";
import { baserowRoute } from "@/lib/baserow/http";
import { credentialHistory } from "@/lib/baserow/connections.server";

// GET /api/baserow/connections/:id/history — credential versions (masked hints only).
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return baserowRoute(request, async () => ({ versions: await credentialHistory((await params).id) }));
}

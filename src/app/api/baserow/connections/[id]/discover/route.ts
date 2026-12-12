import type { NextRequest } from "next/server";
import { baserowRoute } from "@/lib/baserow/http";
import { discoverBaserowWorkspaces } from "@/lib/baserow/structure.server";

// GET /api/baserow/connections/:id/discover — the Baserow workspaces and databases this connection can see (read-only).
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return baserowRoute(request, async () => discoverBaserowWorkspaces((await params).id));
}

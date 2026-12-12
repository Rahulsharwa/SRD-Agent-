import type { NextRequest } from "next/server";
import { actorName, baserowRoute } from "@/lib/baserow/http";
import { connectAllWorkspaces } from "@/lib/baserow/structure.server";

// POST /api/baserow/structure/connect-all — reuse Social Media's Baserow sign-in for every AgentSDR workspace, then check them all (read-only in Baserow).
export async function POST(request: NextRequest) {
  return baserowRoute(request, async (ctx) => connectAllWorkspaces(actorName(ctx)));
}

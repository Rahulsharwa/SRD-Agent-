import type { NextRequest } from "next/server";
import { baserowRoute } from "@/lib/baserow/http";
import { workspaceViews } from "@/lib/baserow/structure.server";

// GET /api/baserow/structure — every workspace purpose: assignment, last stored check, fix plan, last fix, Kuma prompts. No Baserow call.
export async function GET(request: NextRequest) {
  return baserowRoute(request, async () => workspaceViews());
}

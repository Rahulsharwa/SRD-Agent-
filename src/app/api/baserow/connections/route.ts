import type { NextRequest } from "next/server";
import { actorName, baserowRoute, jsonBody } from "@/lib/baserow/http";
import { createBaserowConnection, listBaserowConnections } from "@/lib/baserow/connections.server";

// GET /api/baserow/connections — every Baserow connection (masked), quota groups, workspace assignments.
export async function GET(request: NextRequest) {
  return baserowRoute(request, () => listBaserowConnections());
}

// POST — { name, purpose?, origin, authMethod, token | email + password, makeDefault?, quotaGroupId? }: live read-only check, then save (encrypted).
export async function POST(request: NextRequest) {
  return baserowRoute(request, async (ctx) => createBaserowConnection(await jsonBody(request), actorName(ctx)));
}

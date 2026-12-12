import type { NextRequest } from "next/server";
import { actorName, baserowRoute, jsonBody } from "@/lib/baserow/http";
import { setBaserowSync, SyncAdminError } from "@/lib/baserow/sync/admin.server";

// POST /api/baserow/sync/workspaces — { purpose, enabled }: switch a workspace's sync on or off.
export async function POST(request: NextRequest) {
  return baserowRoute(request, async (ctx) => {
    const body = await jsonBody(request);
    if (typeof body.purpose !== "string" || typeof body.enabled !== "boolean") throw new SyncAdminError("Send { purpose, enabled }.");
    return setBaserowSync(body.purpose, body.enabled, actorName(ctx));
  });
}

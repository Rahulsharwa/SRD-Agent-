import type { NextRequest } from "next/server";
import { actorName, baserowRoute, jsonBody } from "@/lib/baserow/http";
import { setBaserowRowLimit, setBaserowSync, SyncAdminError } from "@/lib/baserow/sync/admin.server";

// POST /api/baserow/sync/workspaces — { purpose, enabled }: switch a workspace's sync on or off.
export async function POST(request: NextRequest) {
  return baserowRoute(request, async (ctx) => {
    const body = await jsonBody(request);
    if (typeof body.purpose !== "string" || typeof body.enabled !== "boolean") throw new SyncAdminError("Send { purpose, enabled }.");
    return setBaserowSync(body.purpose, body.enabled, actorName(ctx));
  });
}

// PATCH /api/baserow/sync/workspaces — { purpose, rowLimit }: the workspace's Baserow row limit (null = unknown).
export async function PATCH(request: NextRequest) {
  return baserowRoute(request, async (ctx) => {
    const body = await jsonBody(request);
    if (typeof body.purpose !== "string" || !(body.rowLimit === null || typeof body.rowLimit === "number")) throw new SyncAdminError("Send { purpose, rowLimit }.");
    return setBaserowRowLimit(body.purpose, body.rowLimit as number | null, actorName(ctx));
  });
}

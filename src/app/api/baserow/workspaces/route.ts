import type { NextRequest } from "next/server";
import { baserowRoute, jsonBody } from "@/lib/baserow/http";
import { assignBaserowWorkspace } from "@/lib/baserow/connections.server";

// PUT /api/baserow/workspaces — { purpose, connectionId, name?, baserowWorkspaceId?, databaseId? }: which connection serves a workspace.
export async function PUT(request: NextRequest) {
  return baserowRoute(request, async () => assignBaserowWorkspace(await jsonBody(request)));
}

import type { NextRequest } from "next/server";
import { actorName, baserowRoute, jsonBody } from "@/lib/baserow/http";
import { disconnectBaserowConnection, getBaserowConnection, updateBaserowConnection } from "@/lib/baserow/connections.server";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, { params }: Params) {
  return baserowRoute(request, async () => getBaserowConnection((await params).id));
}

// PATCH — { name?, purpose?, makeDefault?: true, quotaGroupId?, credentials?: { origin, authMethod, token | email + password } }.
export async function PATCH(request: NextRequest, { params }: Params) {
  return baserowRoute(request, async (ctx) => updateBaserowConnection((await params).id, await jsonBody(request), actorName(ctx)));
}

// DELETE — connections created here only; Social Media's and Imported Leads' are disconnected in their own settings.
export async function DELETE(request: NextRequest, { params }: Params) {
  return baserowRoute(request, async (ctx) => disconnectBaserowConnection((await params).id, actorName(ctx)));
}

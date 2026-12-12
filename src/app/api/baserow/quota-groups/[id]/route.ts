import type { NextRequest } from "next/server";
import { baserowRoute, jsonBody } from "@/lib/baserow/http";
import { updateQuotaGroup } from "@/lib/baserow/connections.server";

// PATCH /api/baserow/quota-groups/:id — { name?, scope?, maxConcurrency? }.
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return baserowRoute(request, async () => updateQuotaGroup((await params).id, await jsonBody(request)));
}

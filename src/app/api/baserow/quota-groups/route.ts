import type { NextRequest } from "next/server";
import { baserowRoute, jsonBody } from "@/lib/baserow/http";
import { createQuotaGroup } from "@/lib/baserow/connections.server";

// POST /api/baserow/quota-groups — { name, origin, scope?, maxConcurrency? (default 8) }.
export async function POST(request: NextRequest) {
  return baserowRoute(request, async () => createQuotaGroup(await jsonBody(request)));
}

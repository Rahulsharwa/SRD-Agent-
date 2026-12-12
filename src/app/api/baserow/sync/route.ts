import type { NextRequest } from "next/server";
import { baserowRoute } from "@/lib/baserow/http";
import { baserowSyncHealth } from "@/lib/baserow/sync/admin.server";

// GET /api/baserow/sync — Sync health: per workspace and table, the outbox by status, open conflicts and stuck rows.
export async function GET(request: NextRequest) {
  return baserowRoute(request, async () => baserowSyncHealth());
}

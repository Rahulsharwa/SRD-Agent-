import type { NextRequest } from "next/server";
import { baserowRoute } from "@/lib/baserow/http";
import { retryOutboxRow } from "@/lib/baserow/sync/admin.server";

type Params = { params: Promise<{ id: string }> };

// POST — try a stuck outbox row again.
export async function POST(request: NextRequest, { params }: Params) {
  return baserowRoute(request, async () => retryOutboxRow((await params).id));
}

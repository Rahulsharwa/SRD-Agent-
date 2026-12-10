import type { NextRequest } from "next/server";
import { socialRoute } from "@/lib/social/http";
import { testZernioConnection } from "@/lib/social/settings.server";

// POST /api/social/settings/zernio/test — lists profiles only.
export async function POST(request: NextRequest) {
  return socialRoute(request, { manage: true }, () => testZernioConnection());
}

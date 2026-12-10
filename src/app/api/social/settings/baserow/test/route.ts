import type { NextRequest } from "next/server";
import { socialRoute } from "@/lib/social/http";
import { testBaserowConnection } from "@/lib/social/settings.server";

// POST /api/social/settings/baserow/test — reads token, tables and fields; never modifies content.
export async function POST(request: NextRequest) {
  return socialRoute(request, { manage: true }, () => testBaserowConnection());
}

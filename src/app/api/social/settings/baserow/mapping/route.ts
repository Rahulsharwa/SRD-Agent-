import type { NextRequest } from "next/server";
import { jsonBody, socialRoute } from "@/lib/social/http";
import { saveTableAndMapping } from "@/lib/social/settings.server";

// PUT /api/social/settings/baserow/mapping — { tableId, mapping? }: validates against the live fields; writes enabled only if every review field is writable.
export async function PUT(request: NextRequest) {
  return socialRoute(request, { manage: true }, async (ctx) => saveTableAndMapping(await jsonBody(request), undefined, ctx.userEmail));
}

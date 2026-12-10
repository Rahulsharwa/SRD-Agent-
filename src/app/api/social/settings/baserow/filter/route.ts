import type { NextRequest } from "next/server";
import { jsonBody, socialRoute } from "@/lib/social/http";
import { previewRowFilter, saveRowFilter } from "@/lib/social/settings.server";

// POST /api/social/settings/baserow/filter — { match, conditions, limit }: runs it against the content table (read-only), not saved.
export async function POST(request: NextRequest) {
  return socialRoute(request, { manage: true }, async () => previewRowFilter(await jsonBody(request)));
}

// PUT — runs it once, then saves it: the Posts board reads only the rows it matches.
export async function PUT(request: NextRequest) {
  return socialRoute(request, { manage: true }, async (ctx) => saveRowFilter(await jsonBody(request), ctx.userEmail));
}

import type { NextRequest } from "next/server";
import { actorName, baserowRoute, jsonBody } from "@/lib/baserow/http";
import { applyConversion, conversionHistory, previewConversion } from "@/lib/baserow/conversion.server";
import { BaserowConnectionError } from "@/lib/baserow/connections.server";

// POST /api/baserow/structure/:purpose/convert — { table, field }: preview a guided type conversion (changes nothing).
// With { table, field, token } (the preview's): run it — values kept, type changed, values written and checked; recorded.
export async function POST(request: NextRequest, { params }: { params: Promise<{ purpose: string }> }) {
  return baserowRoute(request, async (ctx) => {
    const { purpose } = await params;
    const body = await jsonBody(request);
    if (typeof body.table !== "string" || typeof body.field !== "string") throw new BaserowConnectionError("Send { table, field }.");
    if (body.token === undefined) return previewConversion(purpose, body.table, body.field);
    if (typeof body.token !== "string" || !body.token) throw new BaserowConnectionError("Send the preview's token.");
    return applyConversion(purpose, body.table, body.field, body.token, actorName(ctx));
  });
}

// GET /api/baserow/structure/:purpose/convert — past conversions, newest first, with the values each could not convert.
export async function GET(request: NextRequest, { params }: { params: Promise<{ purpose: string }> }) {
  return baserowRoute(request, async () => ({ runs: await conversionHistory((await params).purpose) }));
}

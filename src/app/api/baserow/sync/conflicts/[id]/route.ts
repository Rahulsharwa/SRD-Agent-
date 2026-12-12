import type { NextRequest } from "next/server";
import { actorName, baserowRoute, jsonBody } from "@/lib/baserow/http";
import { resolveConflict, type ConflictAnswer } from "@/lib/baserow/sync/admin.server";

type Params = { params: Promise<{ id: string }> };

// POST — { answer: "dismiss" | "keep_agentsdr" | "recreate" }.
export async function POST(request: NextRequest, { params }: Params) {
  return baserowRoute(request, async (ctx) => {
    const body = await jsonBody(request);
    return resolveConflict((await params).id, body.answer as ConflictAnswer, actorName(ctx));
  });
}

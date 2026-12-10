import type { NextRequest } from "next/server";
import { actorOf, jsonBody, socialRoute } from "@/lib/social/http";
import { reviewPost } from "@/lib/social/posts.server";
import { baserowClient, SocialSettingsError } from "@/lib/social/settings.server";

type Ctx = { params: Promise<{ recordId: string }> };

// POST /api/social/posts/:recordId/review — { action: approve|request_changes|reject, feedback?, accountIds? }
export async function POST(request: NextRequest, { params }: Ctx) {
  const recordId = Number((await params).recordId);
  return socialRoute(request, {}, async (ctx) => {
    if (!Number.isInteger(recordId) || recordId <= 0) throw new SocialSettingsError("Unknown record.", 404);
    const body = await jsonBody(request);
    const action = body.action;
    if (action !== "approve" && action !== "request_changes" && action !== "reject") throw new SocialSettingsError("Unknown action.", 400);
    const accountIds = Array.isArray(body.accountIds) ? body.accountIds.filter((id): id is string => typeof id === "string").slice(0, 50) : undefined;
    const baserow = await baserowClient();
    if (!baserow) throw new SocialSettingsError("Connect Baserow in Settings → Social Media.", 409);
    return reviewPost(baserow, actorOf(ctx), recordId, { action, feedback: typeof body.feedback === "string" ? body.feedback : undefined, accountIds });
  });
}

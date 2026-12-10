import type { NextRequest } from "next/server";
import { socialRoute } from "@/lib/social/http";
import { listPosts } from "@/lib/social/posts.server";
import { baserowClient, SocialSettingsError } from "@/lib/social/settings.server";

// GET /api/social/posts — Baserow content with reviews and dispatches.
export async function GET(request: NextRequest) {
  return socialRoute(request, {}, async () => {
    const baserow = await baserowClient();
    if (!baserow) throw new SocialSettingsError("Connect Baserow in Settings → Social Media.", 409);
    return listPosts(baserow);
  });
}

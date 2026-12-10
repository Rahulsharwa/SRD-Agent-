import type { NextRequest } from "next/server";
import { startConnect } from "@/lib/social/accounts.server";
import { isSocialPlatform } from "@/lib/social/contract";
import { jsonBody, socialRoute } from "@/lib/social/http";
import { SocialSettingsError } from "@/lib/social/settings.server";

// POST /api/social/accounts/connect — { platform } → { authUrl } from Zernio (GET /v1/connect/{platform}). Also Reconnect.
export async function POST(request: NextRequest) {
  return socialRoute(request, { manage: true }, async () => {
    const { platform } = await jsonBody(request);
    if (!isSocialPlatform(platform)) throw new SocialSettingsError("Unknown platform.", 400);
    return { authUrl: await startConnect(platform) };
  });
}

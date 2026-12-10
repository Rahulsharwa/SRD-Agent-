import type { NextRequest } from "next/server";
import { connectAccountById } from "@/lib/social/accounts.server";
import { isSocialPlatform } from "@/lib/social/contract";
import { jsonBody, socialRoute } from "@/lib/social/http";
import { SocialSettingsError } from "@/lib/social/settings.server";

// POST /api/social/accounts/by-id — { platform, accountId }: adds an account already
// authorized in Zernio by its Zernio account id, then tests it (health only; never posts).
export async function POST(request: NextRequest) {
  return socialRoute(request, { manage: true }, async () => {
    const { platform, accountId } = await jsonBody(request);
    if (!isSocialPlatform(platform)) throw new SocialSettingsError("Unknown platform.", 400);
    return connectAccountById(platform, accountId);
  });
}

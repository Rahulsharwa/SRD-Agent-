import type { NextRequest } from "next/server";
import { socialRoute } from "@/lib/social/http";
import { refreshAnalytics } from "@/lib/social/publisher.server";
import { SocialSettingsError, zernioFor } from "@/lib/social/settings.server";

// POST /api/social/analytics/refresh — snapshot every published dispatch's metrics now.
export async function POST(request: NextRequest) {
  return socialRoute(request, {}, async () => {
    const zernio = await zernioFor();
    if (!zernio) throw new SocialSettingsError("Connect Zernio in Settings → Social Media.", 409);
    return refreshAnalytics({ zernio }, { force: true });
  });
}

import type { NextRequest } from "next/server";
import { listAccounts } from "@/lib/social/accounts.server";
import { socialRoute } from "@/lib/social/http";
import { connectionStatus, loadSocialSettings } from "@/lib/social/settings.server";

// GET /api/social/settings — connection status (masked, never a secret), mapping, schedule, accounts.
export async function GET(request: NextRequest) {
  return socialRoute(request, {}, async () => {
    const [baserow, zernio, settings, accounts] = await Promise.all([connectionStatus("baserow"), connectionStatus("zernio"), loadSocialSettings(), listAccounts()]);
    return { baserow, zernio, settings, accounts };
  });
}

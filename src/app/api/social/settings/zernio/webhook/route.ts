import type { NextRequest } from "next/server";
import { appOrigin } from "@/lib/social/accounts.server";
import { socialRoute } from "@/lib/social/http";
import { HANDLED_EVENTS } from "@/lib/social/webhook";
import { SocialSettingsError, zernioCredentials } from "@/lib/social/settings.server";
import { zernioClient } from "@/lib/social/zernio";

// POST /api/social/settings/zernio/webhook — registers /api/webhooks/zernio?org=… with Zernio.
// Needs a public HTTPS deployment: refused for localhost/http, where the poll covers status instead.
export async function POST(request: NextRequest) {
  return socialRoute(request, { manage: true }, async (ctx) => {
    const credentials = await zernioCredentials();
    if (!credentials) throw new SocialSettingsError("Connect Zernio first.", 409);
    const origin = new URL(appOrigin());
    if (origin.protocol !== "https:" || ["localhost", "127.0.0.1", "::1"].includes(origin.hostname)) {
      throw new SocialSettingsError("Webhooks need the app's public HTTPS address. Locally, publishing status is polled instead.", 409);
    }
    const url = `${origin.origin}/api/webhooks/zernio?org=${encodeURIComponent(ctx.organizationId)}`;
    const webhook = await zernioClient(credentials.apiKey).registerWebhook(url, HANDLED_EVENTS, credentials.webhookSecret);
    return { ok: true, url, active: webhook?.isActive ?? null };
  });
}
